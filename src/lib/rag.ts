import type { Env, RetrievedChunk } from '../types';
import { chunkText } from './chunker';
import { newId, nowSeconds } from './ids';
import { sha256Hex } from './crypto';
import { recordEmbeddingTokens } from './usage';
import { errorText } from './operations';

// Workers AI accepts a bounded array per embedding call.
const EMBED_BATCH = 50;
// Vectorize accepts up to 1000 vectors per upsert.
const UPSERT_BATCH = 500;

/**
 * Embeds text and meters what it cost.
 *
 * Workers AI does not always report token usage for embedding models. When it
 * does not, spend is estimated from character count at the usual four
 * characters per token, so the figure is an order-of-magnitude guide rather
 * than a billing record. The usage page labels it as such.
 */
async function embed(env: Env, texts: string[], tenantId: string): Promise<number[][]> {
  const vectors: number[][] = [];
  let tokens = 0;

  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    const batch = texts.slice(i, i + EMBED_BATCH);
    // The Workers AI binding types model names as a closed union, so the
    // configurable EMBEDDING_MODEL is passed through an explicit cast.
    const result = (await env.AI.run(env.EMBEDDING_MODEL as never, {
      text: batch,
    } as never)) as unknown as {
      data: number[][];
      usage?: { total_tokens?: number; prompt_tokens?: number };
    };

    vectors.push(...result.data);
    tokens +=
      result.usage?.total_tokens ??
      result.usage?.prompt_tokens ??
      Math.ceil(batch.reduce((sum, text) => sum + text.length, 0) / 4);
  }

  // Metering must never break the thing being metered.
  await recordEmbeddingTokens(env, tenantId, tokens).catch((error) => {
    console.error(`failed to record embedding usage tenant=${tenantId}`, error);
  });

  return vectors;
}

export interface IngestResult {
  documentId: string;
  chunkCount: number;
  deduplicated: boolean;
  /** Set when another document already holds this exact text. */
  duplicateOf?: { id: string; title: string } | null;
  status: string;
}

/**
 * Ingests one knowledge base document for a tenant: chunk, embed, store the
 * text in D1 and the vectors in Vectorize tagged with the tenant id.
 */
export async function ingestDocument(
  env: Env,
  tenantId: string,
  title: string,
  content: string,
  source: string | null,
  replacesId: string | null = null,
): Promise<IngestResult> {
  const contentHash = await sha256Hex(`${title}::${content}`);

  const existing = await env.DB.prepare(
    "SELECT id, chunk_count, status FROM documents WHERE tenant_id = ? AND content_hash = ? AND status != 'superseded'",
  )
    .bind(tenantId, contentHash)
    .first<{ id: string; chunk_count: number; status: string }>();
  if (existing && ['ready', 'indexing'].includes(existing.status)) {
    return { documentId: existing.id, chunkCount: existing.chunk_count, deduplicated: true, status: existing.status };
  }

  /**
    * The identity hash covers the title too, so the same price list saved under
    * two names is two documents competing for the same question. That is worth
    * warning about rather than blocking: a client may legitimately want both.
    */
  const twin = await env.DB.prepare(
    "SELECT id, title FROM documents WHERE tenant_id = ? AND content = ? AND status IN ('ready','indexing') LIMIT 1",
  )
    .bind(tenantId, content)
    .first<{ id: string; title: string }>();

  const chunks = chunkText(content);
  if (chunks.length === 0) throw new Error('Dokumen tidak berisi teks yang bisa diindeks.');

  const documentId = existing?.id ?? newId('doc');
  const parent = replacesId ? await env.DB.prepare("SELECT id, version FROM documents WHERE id = ? AND tenant_id = ? AND status = 'ready'")
    .bind(replacesId, tenantId).first<{ id: string; version: number }>() : null;
  if (replacesId && !parent) throw new Error('Dokumen yang diganti tidak tersedia atau belum siap.');

  await env.DB.prepare(
    `INSERT OR IGNORE INTO documents (id, tenant_id, title, source, content_hash, chunk_count, content, created_at,
      updated_at, status, version, replaces_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
  )
    .bind(documentId, tenantId, title, source, contentHash, chunks.length, content, nowSeconds(), nowSeconds(),
      parent ? parent.version + 1 : 1, parent?.id ?? null)
    .run();

  const claimed = await env.DB.prepare(`UPDATE documents SET status = 'indexing', error = NULL, indexed_at = NULL,
    index_lease_until = ?, updated_at = ? WHERE id = ? AND status IN ('pending', 'failed') RETURNING id`)
    .bind(nowSeconds() + 300, nowSeconds(), documentId).first();
  if (!claimed) {
    const current = await env.DB.prepare("SELECT id, chunk_count, status FROM documents WHERE tenant_id = ? AND content_hash = ? AND status != 'superseded'")
      .bind(tenantId, contentHash).first<{ id: string; chunk_count: number; status: string }>();
    if (!current) throw new Error('Dokumen berubah saat diunggah; muat ulang lalu coba lagi.');
    return { documentId: current.id, chunkCount: current.chunk_count, deduplicated: true, status: current.status };
  }

  try {
  // Retries replace only staging chunks. The previous ready document remains active.
  const oldChunks = await env.DB.prepare('SELECT id FROM chunks WHERE document_id = ? AND active = 0').bind(documentId).all<{ id: string }>();
  for (let i = 0; i < oldChunks.results.length; i += 500) {
    await env.VECTORIZE.deleteByIds(oldChunks.results.slice(i, i + 500).map((row) => row.id));
  }
  await env.DB.prepare('DELETE FROM chunks WHERE document_id = ? AND active = 0').bind(documentId).run();

  // Each chunk is prefixed with its document title so the embedding carries
  // topical context that a bare fragment would lose.
  const vectors = await embed(
    env,
    chunks.map((chunk) => `${title}\n\n${chunk.text}`),
    tenantId,
  );

  const chunkRows = chunks.map((chunk) => ({ id: newId('chk'), ...chunk }));

  await env.DB.batch(
    chunkRows.map((chunk) =>
      env.DB.prepare(
        'INSERT INTO chunks (id, document_id, tenant_id, ordinal, text, active) VALUES (?, ?, ?, ?, ?, 0)',
      ).bind(chunk.id, documentId, tenantId, chunk.ordinal, chunk.text),
    ),
  );

  const toUpsert = chunkRows.map((chunk, index) => ({
    id: chunk.id,
    values: vectors[index] as number[],
    metadata: { tenant_id: tenantId, document_id: documentId, title },
  }));
  for (let i = 0; i < toUpsert.length; i += UPSERT_BATCH) {
    await env.VECTORIZE.upsert(toUpsert.slice(i, i + UPSERT_BATCH));
  }

  await env.DB.prepare('UPDATE documents SET indexed_at = ?, updated_at = ? WHERE id = ?')
    .bind(nowSeconds(), nowSeconds(), documentId).run();
  return {
    documentId,
    chunkCount: chunks.length,
    deduplicated: false,
    duplicateOf: twin && twin.id !== documentId ? twin : null,
    status: 'indexing',
  };
  } catch (error) {
    await env.DB.prepare("UPDATE documents SET status = 'failed', error = ?, index_lease_until = 0, updated_at = ? WHERE id = ?")
      .bind(errorText(error), nowSeconds(), documentId).run();
    throw error;
  }
}

/** Publish staged versions only after the vectors are visible. Text/version switch is atomic in D1. */
export async function finalizeDocuments(env: Env, tenantId?: string): Promise<void> {
  await env.DB.prepare(`UPDATE documents SET status = 'failed', error = 'Proses indexing terputus. Coba indeks ulang.'
    WHERE status = 'indexing' AND index_lease_until < ? AND indexed_at IS NULL`).bind(nowSeconds()).run();
  const docs = await env.DB.prepare(`SELECT id, tenant_id, replaces_id, chunk_count, indexed_at FROM documents
    WHERE status = 'indexing' AND indexed_at <= ? ${tenantId ? 'AND tenant_id = ?' : ''} LIMIT 10`)
    .bind(nowSeconds() - 3, ...(tenantId ? [tenantId] : [])).all<{ id: string; tenant_id: string; replaces_id: string | null; chunk_count: number; indexed_at: number }>();
  for (const doc of docs.results) {
    const chunks = await env.DB.prepare('SELECT id FROM chunks WHERE document_id = ?').bind(doc.id).all<{ id: string }>();
    let visible = 0;
    for (let i = 0; i < chunks.results.length; i += 100) {
      visible += (await env.VECTORIZE.getByIds(chunks.results.slice(i, i + 100).map((row) => row.id))).length;
    }
    if (!visible || visible !== doc.chunk_count) {
      if (doc.indexed_at < nowSeconds() - 900) await env.DB.prepare(`UPDATE documents SET status = 'failed',
        error = 'Index belum tersedia setelah 15 menit. Coba indeks ulang.', index_lease_until = 0 WHERE id = ? AND status = 'indexing'`).bind(doc.id).run();
      continue;
    }
    // Evaluate the source version inside the same transaction as publication.
    await env.DB.batch([
      env.DB.prepare(`UPDATE documents SET status = 'ready', reviewed_at = ?, updated_at = ?, index_lease_until = 0
        WHERE id = ? AND status = 'indexing' AND (replaces_id IS NULL OR EXISTS
          (SELECT 1 FROM documents parent WHERE parent.id = documents.replaces_id AND parent.status = 'ready'))`)
        .bind(nowSeconds(), nowSeconds(), doc.id),
      env.DB.prepare("UPDATE documents SET status = 'superseded' WHERE id = ? AND changes() > 0").bind(doc.replaces_id),
      env.DB.prepare("UPDATE chunks SET active = 1 WHERE document_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'ready')").bind(doc.id, doc.id),
      env.DB.prepare("UPDATE chunks SET active = 0 WHERE document_id = ? AND EXISTS (SELECT 1 FROM documents WHERE id = ? AND status = 'superseded')").bind(doc.replaces_id, doc.replaces_id),
      env.DB.prepare(`UPDATE documents SET status = 'failed', error = 'Versi sumber sudah berubah. Muat ulang dokumen terbaru.'
        WHERE id = ? AND status = 'indexing' AND replaces_id IS NOT NULL
        AND NOT EXISTS (SELECT 1 FROM documents parent WHERE parent.id = documents.replaces_id AND parent.status = 'ready')`).bind(doc.id),
    ]);
  }
  // Retain version text for audit, but remove obsolete vectors from search candidates.
  const obsolete = await env.DB.prepare(`SELECT c.id FROM chunks c JOIN documents d ON d.id = c.document_id
    WHERE c.active = 0 AND d.status IN ('superseded','failed') ${tenantId ? 'AND c.tenant_id = ?' : ''} LIMIT 500`)
    .bind(...(tenantId ? [tenantId] : [])).all<{ id: string }>();
  if (obsolete.results.length) {
    await env.VECTORIZE.deleteByIds(obsolete.results.map((row) => row.id));
    await env.DB.batch(obsolete.results.map((row) => env.DB.prepare('DELETE FROM chunks WHERE id = ? AND active = 0').bind(row.id)));
  }
}

/** Full stored text of one document, for reading it back in the console. */
export async function getDocument(env: Env, tenantId: string, documentId: string) {
  return env.DB.prepare(
    `SELECT id, title, source, chunk_count, content, created_at, status, error, version, reviewed_at, replaces_id
     FROM documents WHERE id = ? AND tenant_id = ?`,
  )
    .bind(documentId, tenantId)
    .first<{
      id: string;
      title: string;
      source: string | null;
      chunk_count: number;
      content: string;
      created_at: number;
    }>();
}

export async function deleteDocument(
  env: Env,
  tenantId: string,
  documentId: string,
): Promise<boolean> {
  const document = await env.DB.prepare('SELECT id FROM documents WHERE id = ? AND tenant_id = ?')
    .bind(documentId, tenantId)
    .first<{ id: string }>();
  if (!document) return false;

  // Vectorize sits outside the D1 cascade, so its vectors go first.
  const chunks = await env.DB.prepare('SELECT id FROM chunks WHERE document_id = ?')
    .bind(documentId)
    .all<{ id: string }>();
  const ids = chunks.results.map((row) => row.id);
  for (let i = 0; i < ids.length; i += 500) await env.VECTORIZE.deleteByIds(ids.slice(i, i + 500));

  // chunks rows cascade from the documents delete.
  await env.DB.prepare('DELETE FROM documents WHERE id = ?').bind(documentId).run();
  return true;
}

/**
 * Retrieves general overview passages (from ready documents) when a customer asks
 * broad conversational or introductory questions that don't match specific product terms.
 */
export async function getOverviewChunks(
  env: Env,
  tenantId: string,
  limit = 4,
): Promise<RetrievedChunk[]> {
  const rows = await env.DB.prepare(
    `SELECT c.id, c.text, d.title
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE c.tenant_id = ? AND c.active = 1 AND d.status = 'ready'
     ORDER BY
       CASE
         WHEN lower(d.title) LIKE '%profil%' OR lower(d.title) LIKE '%tentang%' OR lower(d.title) LIKE '%identitas%' THEN 0
         WHEN lower(d.title) LIKE '%produk%' OR lower(d.title) LIKE '%fitur%' OR lower(d.title) LIKE '%layanan%' THEN 1
         WHEN lower(d.title) LIKE '%harga%' OR lower(d.title) LIKE '%paket%' OR lower(d.title) LIKE '%biaya%' THEN 2
         ELSE 3
       END,
       d.created_at ASC, c.ordinal ASC LIMIT ?`,
  )
    .bind(tenantId, limit)
    .all<{ id: string; text: string; title: string }>();

  return rows.results.map((r) => ({ text: r.text, title: r.title, score: 0.5 }));
}

const STOP_WORDS = new Set([
  'yang', 'untuk', 'pada', 'ke', 'para', 'namun', 'menurut', 'antara', 'dia', 'mereka',
  'anda', 'kita', 'aku', 'kamu', 'kami', 'serta', 'di', 'dari', 'oleh', 'setelah',
  'tentang', 'karena', 'ketika', 'walaupun', 'sambil', 'sampai', 'sejak', 'jika',
  'agar', 'supaya', 'atau', 'dan', 'ini', 'itu', 'adalah', 'yaitu', 'yakni', 'apa',
  'sih', 'dong', 'ya', 'kan', 'min', 'kak', 'gan', 'sis', 'bro', 'halo', 'hai', 'bisa', 'mau',
  'tolong', 'info', 'tanya', 'ada', 'tidak', 'nggak', 'gak', 'bukan',
]);

const SYNONYMS: Record<string, string> = {
  kouta: 'kuota',
  quota: 'kuota',
  qouta: 'kuota',
  hrg: 'harga',
  brp: 'berapa',
  brapa: 'berapa',
  pket: 'paket',
  langganan: 'paket',
  biaya: 'harga',
  tarif: 'harga',
  pricelist: 'harga',
};

/**
 * Fast sub-millisecond keyword retrieval in D1.
 * Skips the 2-3 second Workers AI embedding network hop whenever text contains clear keywords.
 */
export async function fastKeywordRetrieve(
  env: Env,
  tenantId: string,
  query: string,
  limit = 4,
): Promise<RetrievedChunk[]> {
  const rawWords = query
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .split(/\s+/)
    .filter((w) => w.length >= 3 && !STOP_WORDS.has(w));

  const termSet = new Set<string>();
  for (const w of rawWords) {
    termSet.add(w);
    if (SYNONYMS[w]) termSet.add(SYNONYMS[w]);
    const stemmed = w.replace(/(nya|kan|kah|lah|ku|mu)$/, '');
    if (stemmed.length >= 3 && !STOP_WORDS.has(stemmed)) {
      termSet.add(stemmed);
      if (SYNONYMS[stemmed]) termSet.add(SYNONYMS[stemmed]);
    }
  }

  const terms = Array.from(termSet).slice(0, 5);
  if (terms.length === 0) return [];

  const conditions = terms.map(() => '(lower(c.text) LIKE ? OR lower(d.title) LIKE ?)').join(' OR ');
  const bindings: string[] = [];
  for (const term of terms) {
    bindings.push(`%${term}%`, `%${term}%`);
  }

  const rows = await env.DB.prepare(
    `SELECT c.id, c.text, d.title
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE c.tenant_id = ? AND c.active = 1 AND d.status = 'ready' AND (${conditions})
     ORDER BY
       CASE
         WHEN lower(d.title) LIKE ? THEN 0
         ELSE 1
       END,
       c.ordinal ASC LIMIT ?`,
  )
    .bind(tenantId, ...bindings, `%${terms[0]}%`, limit)
    .all<{ id: string; text: string; title: string }>();

  return (rows.results ?? []).map((r) => ({ text: r.text, title: r.title, score: 0.85 }));
}

/**
 * Retrieves the passages most relevant to a customer question. The tenant_id
 * metadata filter is the tenancy boundary: without it one customer's bot
 * could answer from another customer's documents.
 */
export async function retrieve(
  env: Env,
  tenantId: string,
  query: string,
  topK = 5,
  minScore = 0.32,
): Promise<RetrievedChunk[]> {
  const [vector] = await embed(env, [query], tenantId);
  if (!vector) return [];

  const matches = await env.VECTORIZE.query(vector, {
    topK: Math.min(100, topK * 4),
    filter: { tenant_id: tenantId },
    returnMetadata: 'indexed',
  });

  const relevant = matches.matches.filter((match) => match.score >= minScore);
  if (relevant.length === 0) return [];

  const placeholders = relevant.map(() => '?').join(',');
  const rows = await env.DB.prepare(
    `SELECT c.id, c.text, d.title
     FROM chunks c JOIN documents d ON d.id = c.document_id
     WHERE c.id IN (${placeholders}) AND c.tenant_id = ? AND c.active = 1 AND d.status = 'ready'`,
  )
    .bind(...relevant.map((match) => match.id), tenantId)
    .all<{ id: string; text: string; title: string }>();

  const byId = new Map(rows.results.map((row) => [row.id, row]));
  return relevant
    .map((match) => {
      const row = byId.get(match.id);
      return row ? { text: row.text, title: row.title, score: match.score } : null;
    })
    .filter((chunk): chunk is RetrievedChunk => chunk !== null).slice(0, topK);
}

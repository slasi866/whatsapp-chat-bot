type MessageKey = 'fallback' | 'quota' | 'handover' | 'noReference' | 'clarify' | 'indexing' | 'greeting' | 'media' | 'rate' | 'money';
const messages: Record<string, Record<MessageKey, string>> = {
  id: {
    fallback: 'Maaf atas ketidaknyamanannya, pesan Kakak sudah kami teruskan ke tim kami untuk dibantu lebih lanjut ya. 🙏',
    quota: 'Pesan Anda sudah kami simpan. Tim kami akan segera meninjau dan membantu percakapan ini ya. 🙏',
    handover: 'Baik Kak, percakapan ini sudah kami teruskan ke tim kami. Tim kami akan segera menghubungi Kakak langsung di chat ini (waktu respons bergantung pada ketersediaan agent ya). 🙏',
    noReference: 'Terima kasih atas pertanyaannya. Boleh sebutkan lebih detail nama produk atau info yang ingin Kakak ketahui? Atau ketik “agent” jika ingin dibantu langsung oleh tim kami.',
    clarify: 'Produk atau layanan mana yang Anda maksud? Sebutkan namanya agar saya tidak keliru.',
    indexing: 'Dokumen bisnis sedang diproses. Mohon coba lagi sebentar, atau ketik “agent” untuk bantuan manusia.',
    greeting: 'Halo! Ada yang bisa kami bantu seputar produk dan layanan kami?',
    media: 'Lampiran Anda sudah dicatat. Mohon jelaskan kebutuhan Anda dalam teks; tim kami akan meninjau percakapan ini di inbox ya.',
    rate: 'Pesan Anda sudah tersimpan. Mohon tunggu sebentar sebelum meminta balasan otomatis berikutnya.',
    money: 'Untuk detail harga atau penawaran khusus tersebut, percakapan ini sudah kami teruskan ke tim kami ya Kak. 🙏',
  },
  en: {
    fallback: 'Automatic replies are temporarily unavailable. This conversation is in our team’s support inbox.',
    quota: 'Automatic replies are currently unavailable. Your message is saved in our team’s inbox for review.',
    handover: 'Your conversation is in our team’s support inbox. Response time depends on agent availability.',
    noReference: 'I could not find that information in the business documents. Please name the product or add details, or type “agent” for human support.',
    clarify: 'Which product or service do you mean? Please name it so I can look up the right information.',
    indexing: 'Business documents are being processed. Please try again shortly, or type “agent” for human support.',
    greeting: 'Hello! How can we help? Please name the product or service you want to ask about.',
    media: 'Your attachment has been recorded. Please describe your request in text; our team can review this conversation in the inbox.',
    rate: 'Your message is saved. Please wait a moment before requesting another automatic reply.',
    money: 'I cannot confirm that price information. This conversation is in our team’s support inbox.',
  },
  ms: {
    fallback: 'Balasan automatik sedang bermasalah. Perbualan ini berada dalam peti masuk bantuan pasukan kami.',
    quota: 'Balasan automatik tidak tersedia sekarang. Mesej anda disimpan untuk semakan pasukan kami.',
    handover: 'Perbualan anda berada dalam peti masuk bantuan. Masa respons bergantung pada ketersediaan ejen.',
    noReference: 'Maklumat itu belum ditemui dalam dokumen perniagaan. Nyatakan produk atau butiran lanjut, atau taip “agent” untuk bantuan manusia.',
    clarify: 'Produk atau perkhidmatan manakah yang anda maksudkan? Sila nyatakan namanya.',
    indexing: 'Dokumen sedang diproses. Cuba sebentar lagi, atau taip “agent” untuk bantuan manusia.',
    greeting: 'Helo! Apakah produk atau perkhidmatan yang ingin anda tanyakan?',
    media: 'Lampiran anda telah direkodkan. Sila jelaskan permintaan dalam teks untuk semakan pasukan kami.',
    rate: 'Mesej anda disimpan. Sila tunggu sebentar sebelum meminta balasan automatik seterusnya.',
    money: 'Saya belum dapat mengesahkan harga itu. Perbualan ini berada dalam peti masuk bantuan pasukan kami.',
  },
  jv: {
    fallback: 'Nyuwun pangapunten, wangsulan otomatis lagi gangguan. Pacelathon mlebet antrean pitulungan tim kula.',
    quota: 'Wangsulan otomatis saweg mboten kasedhiya. Pesen panjenengan sampun kasimpen kangge dipunpriksa tim.',
    handover: 'Pacelathon panjenengan sampun mlebet antrean pitulungan. Wektu wangsulan gumantung kasedhiyan petugas.',
    noReference: 'Informasi punika dereng wonten ing dokumen. Mangga sebataken produk utawi katrangan tambahan, utawi ketik “agent”.',
    clarify: 'Produk utawi layanan menapa ingkang dipunmaksud? Mangga sebataken namanipun.',
    indexing: 'Dokumen saweg dipunproses. Mangga nyobi malih mengke, utawi ketik “agent”.',
    greeting: 'Sugeng rawuh! Produk utawi layanan menapa ingkang badhe dipuntakokaken?',
    media: 'Lampiran sampun kacathet. Mangga jlentrehaken kabutuhan kanthi teks supados saged dipunpriksa tim.',
    rate: 'Pesen sampun kasimpen. Mangga ngentosi sekedhap sadurunge nyuwun wangsulan otomatis malih.',
    money: 'Rega punika dereng saged dipunpasthekaken. Pacelathon mlebet antrean pitulungan tim.',
  },
};
export function localMessage(language: string, key: MessageKey): string {
  return (messages[language] ?? messages.id)![key];
}

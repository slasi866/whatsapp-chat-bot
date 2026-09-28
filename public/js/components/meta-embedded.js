import { h } from '../core/dom.js';
import { button, notice } from './ui.js';
import { infoDialog } from '../core/modal.js';

let sdkLoadedPromise = null;

/**
 * Loads the Facebook JavaScript SDK asynchronously and initializes it.
 * @param {string} appId
 */
export function loadFacebookSdk(appId) {
  if (window.FB) {
    try {
      window.FB.init({
        appId,
        autoLogAppEvents: true,
        xfbml: true,
        version: 'v23.0',
      });
    } catch {}
    return Promise.resolve(window.FB);
  }

  if (sdkLoadedPromise) return sdkLoadedPromise;

  sdkLoadedPromise = new Promise((resolve, reject) => {
    window.fbAsyncInit = function () {
      try {
        window.FB.init({
          appId,
          autoLogAppEvents: true,
          xfbml: true,
          version: 'v23.0',
        });
        resolve(window.FB);
      } catch (err) {
        reject(err);
      }
    };

    if (!document.getElementById('facebook-jssdk')) {
      const script = document.createElement('script');
      script.id = 'facebook-jssdk';
      script.src = 'https://connect.facebook.net/en_US/sdk.js';
      script.async = true;
      script.defer = true;
      script.onerror = () => reject(new Error('Gagal memuat Facebook SDK. Periksa koneksi internet atau ad blocker.'));
      document.head.appendChild(script);
    }
  });

  return sdkLoadedPromise;
}

/**
 * Launches the official Meta WhatsApp Embedded Signup popup.
 *
 * @param {object} options
 * @param {string} options.appId - Meta App ID
 * @param {string} [options.configId] - Embedded Signup Configuration ID
 * @param {function(object): void} options.onComplete - Called with { code, accessToken, phoneNumberId, wabaId }
 * @param {function(string): void} options.onError - Called with error message string
 * @param {function(): void} [options.onCancel] - Called when user closes popup without connecting
 */
export async function launchWhatsAppSignup({ appId, configId, onComplete, onError, onCancel }) {
  if (!appId) {
    infoDialog({
      title: 'Meta App Belum Dikonfigurasi',
      description:
        'Meta App ID belum diatur pada sistem. Platform owner/admin dapat mengisinya di menu Platform > Pengaturan.',
      content: notice(
        'Untuk menghubungkan secara manual sementara ini, gunakan opsi "Input Token Manual" di bawah.',
        'info',
      ),
    });
    return;
  }

  let sessionInfo = null;

  const messageListener = (event) => {
    if (event.origin !== 'https://www.facebook.com' && event.origin !== 'https://web.facebook.com') {
      return;
    }

    try {
      const data = typeof event.data === 'string' ? JSON.parse(event.data) : event.data;
      if (data && data.type === 'WA_EMBEDDED_SIGNUP') {
        if (data.event === 'FINISH') {
          sessionInfo = data.data;
        } else if (data.event === 'CANCEL') {
          window.removeEventListener('message', messageListener);
          onCancel?.();
        } else if (data.event === 'ERROR') {
          window.removeEventListener('message', messageListener);
          onError?.(data.data?.error_message || 'Terjadi kesalahan saat pendaftaran Meta.');
        }
      }
    } catch {}
  };

  window.addEventListener('message', messageListener);

  try {
    await loadFacebookSdk(appId);

    const loginOptions = {
      response_type: 'code',
      override_default_response_type: true,
      extras: {
        setup: {},
        feature: 'whatsapp_embedded_signup',
        sessionInfoVersion: '2',
      },
    };

    if (configId) {
      loginOptions.config_id = configId;
    }

    window.FB.login((response) => {
      window.removeEventListener('message', messageListener);

      if (response && response.authResponse) {
        const code = response.authResponse.code;
        const accessToken = response.authResponse.accessToken;

        onComplete?.({
          code,
          accessToken,
          phoneNumberId: sessionInfo?.phone_number_id,
          wabaId: sessionInfo?.waba_id,
        });
      } else {
        onCancel?.();
      }
    }, loginOptions);
  } catch (err) {
    window.removeEventListener('message', messageListener);
    onError?.(err?.message || 'Gagal membuka popup Meta Facebook Login.');
  }
}

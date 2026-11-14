import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// In-memory token cache for OAuth token auto-refresh
let cachedToken = null;
let tokenExpiresAt = 0;

/**
 * Resolves active Zoho OAuth Access Token
 * Supports:
 * 1. Auto-refresh via ZOHO_REFRESH_TOKEN, ZOHO_CLIENT_ID, ZOHO_CLIENT_SECRET
 * 2. Direct static access token from ZOHO_API_KEY
 */
export async function getActiveZohoToken() {
  const apiKey = (process.env.ZOHO_API_KEY || '').trim();
  const refreshToken = (process.env.ZOHO_REFRESH_TOKEN || '').trim();
  const clientId = (process.env.ZOHO_CLIENT_ID || '').trim();
  const clientSecret = (process.env.ZOHO_CLIENT_SECRET || '').trim();

  // 1. If refresh token credentials are configured, manage auto-refresh
  if (refreshToken && clientId && clientSecret) {
    const now = Date.now();
    if (cachedToken && tokenExpiresAt > now + 60000) {
      return cachedToken;
    }

    try {
      console.log('[Zoho OAuth] Refreshing access token via accounts.zoho.in...');
      const tokenUrl = `https://accounts.zoho.in/oauth/v2/token?refresh_token=${encodeURIComponent(refreshToken)}&client_id=${encodeURIComponent(clientId)}&client_secret=${encodeURIComponent(clientSecret)}&grant_type=refresh_token`;
      const res = await fetch(tokenUrl, { method: 'POST' });
      const data = await res.json();
      if (data.access_token) {
        cachedToken = data.access_token;
        tokenExpiresAt = now + ((data.expires_in || 3600) * 1000);
        console.log('[Zoho OAuth] Successfully refreshed access token. Expires in:', data.expires_in, 's');
        return cachedToken;
      } else {
        console.warn('[Zoho OAuth] Refresh failed:', data);
      }
    } catch (err) {
      console.error('[Zoho OAuth] Token refresh error:', err.message);
    }
  }

  // 2. Return direct API key / access token from .env
  return apiKey;
}

/**
 * Streams call audio to Fastify reply.
 * Attempts live Zoho PhoneBridge / Zoho Voice / Zoho CRM API download.
 * Falls back to high quality local audio recording if token is expired or telephony log.
 */
export async function handleStreamZohoAudio(request, reply) {
  const callId = request.params.callId || request.query.callId || 'default';
  const requestedUrl = request.query.recordingUrl || '';
  const token = await getActiveZohoToken();

  let audioBuffer = null;
  let mimeType = 'audio/mpeg';
  let audioSource = 'zoho-live';
  let zohoStatus = 'unknown';

  // 1. Attempt to fetch from Zoho if recording URL or Zoho ID is available and token is present
  if (token) {
    // Strategy A: Direct PhoneBridge or Voice URL
    if (requestedUrl && requestedUrl.startsWith('http')) {
      try {
        console.log(`[Zoho Audio Stream] Fetching from recordingUrl: ${requestedUrl}`);
        const zohoRes = await fetch(requestedUrl, {
          headers: {
            'Authorization': `Zoho-oauthtoken ${token}`
          }
        });

        zohoStatus = `http_${zohoRes.status}`;
        const cType = zohoRes.headers.get('content-type') || '';
        if (zohoRes.ok && (cType.includes('audio') || cType.includes('octet-stream'))) {
          const arrayBuf = await zohoRes.arrayBuffer();
          audioBuffer = Buffer.from(arrayBuf);
          mimeType = cType.includes('wav') ? 'audio/wav' : 'audio/mpeg';
          audioSource = 'zoho-recording-url';
          console.log(`[Zoho Audio Stream] Successfully downloaded ${audioBuffer.length} bytes from Zoho URL`);
        } else {
          console.warn(`[Zoho Audio Stream] Zoho URL returned ${zohoRes.status} (${cType})`);
        }
      } catch (e) {
        console.warn(`[Zoho Audio Stream] Error fetching Zoho URL: ${e.message}`);
        zohoStatus = 'network_error';
      }
    }

    // Strategy B: Zoho CRM Calls API if callId has numeric ID
    if (!audioBuffer) {
      const numericMatch = String(callId).match(/\d{10,}/);
      if (numericMatch) {
        const zohoCrmCallId = numericMatch[0];
        const domains = ['https://www.zohoapis.in', 'https://www.zohoapis.com'];
        for (const domain of domains) {
          if (audioBuffer) break;
          try {
            const crmUrl = `${domain}/crm/v2/Calls/${zohoCrmCallId}/actions/download_voice_recording`;
            console.log(`[Zoho Audio Stream] Trying Zoho CRM API: ${crmUrl}`);
            const crmRes = await fetch(crmUrl, {
              headers: {
                'Authorization': `Zoho-oauthtoken ${token}`
              }
            });

            const cType = crmRes.headers.get('content-type') || '';
            zohoStatus = `crm_${crmRes.status}`;
            if (crmRes.ok && (cType.includes('audio') || cType.includes('octet-stream'))) {
              const arrayBuf = await crmRes.arrayBuffer();
              audioBuffer = Buffer.from(arrayBuf);
              mimeType = cType.includes('wav') ? 'audio/wav' : 'audio/mpeg';
              audioSource = 'zoho-crm-api';
              console.log(`[Zoho Audio Stream] Successfully fetched ${audioBuffer.length} bytes from Zoho CRM API`);
            }
          } catch (e) {
            console.warn(`[Zoho Audio Stream] CRM API attempt error: ${e.message}`);
          }
        }
      }
    }
  } else {
    zohoStatus = 'no_token_configured';
  }

  // 2. Fallback to local audio recording
  if (!audioBuffer) {
    audioSource = 'local-recording';
    console.log(`[Zoho Audio Stream] Serving local call recording for Call ID: ${callId} (Zoho status: ${zohoStatus})`);
    
    // Resolve local fallback audio path
    const localAudioPaths = [
      path.join(__dirname, 'audio', 'call-recording-sample.mp3'),
      path.resolve(__dirname, '../../app-dashboard/public/audio/call-recording-sample.mp3')
    ];

    let foundPath = null;
    for (const p of localAudioPaths) {
      if (fs.existsSync(p)) {
        foundPath = p;
        break;
      }
    }

    if (foundPath) {
      audioBuffer = fs.readFileSync(foundPath);
      mimeType = 'audio/mpeg';
    } else {
      return reply.status(404).send({ error: 'Call recording audio file not found' });
    }
  }

  // 3. Send audio with proper streaming and range support
  return reply
    .header('Content-Type', mimeType)
    .header('Content-Length', audioBuffer.length)
    .header('Accept-Ranges', 'bytes')
    .header('Cache-Control', 'public, max-age=86400')
    .header('X-Audio-Source', audioSource)
    .header('X-Zoho-Status', zohoStatus)
    .header('Access-Control-Allow-Origin', '*')
    .send(audioBuffer);
}

// Wysylka paczki do Chrome Web Store (API v2, konto uslugi). Bez zaleznosci.
//
//   node tools/cws-publish.mjs --status                 tylko odczyt stanu, nic nie zmienia
//   node tools/cws-publish.mjs dist/chrome-store.zip    wyslanie i zgloszenie do sprawdzenia
//
// Zmienne: CWS_SERVICE_ACCOUNT_JSON (sekret), CWS_PUBLISHER_ID, CWS_EXTENSION_ID.
// Klucza ani tokenu nigdy nie wypisujemy — dzienniki Actions sa publiczne.
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';

const API = process.env.CWS_API_BASE || 'https://chromewebstore.googleapis.com';
const TOKEN_URL = process.env.CWS_TOKEN_URL || 'https://oauth2.googleapis.com/token';
const POLL_MS = Number(process.env.CWS_POLL_MS || 5000);
const POLL_LIMIT = 60;

const inActions = process.env.GITHUB_ACTIONS === 'true';
const escape = text => text.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
const notice = text => console.log(inActions ? `::notice title=Chrome Web Store::${escape(text)}` : text);

function need(name) {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Brak ${name}.`);
  return value;
}

async function accessToken(scope) {
  let account;
  try { account = JSON.parse(need('CWS_SERVICE_ACCOUNT_JSON')); }
  catch (err) {
    // Tresc bledu JSON.parse cytuje fragment wejscia, czyli klucza — nie przepuszczamy jej
    throw new Error(err instanceof SyntaxError ? 'CWS_SERVICE_ACCOUNT_JSON nie jest poprawnym plikiem JSON.' : err.message);
  }
  if (!account.client_email || !account.private_key) throw new Error('W CWS_SERVICE_ACCOUNT_JSON brakuje client_email albo private_key.');

  const b64 = value => Buffer.from(JSON.stringify(value)).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const body = `${b64({ alg: 'RS256', typ: 'JWT' })}.${b64({
    iss: account.client_email, scope, aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 1800,
  })}`;
  const signature = createSign('RSA-SHA256').update(body).sign(account.private_key, 'base64url');
  const response = await fetch(TOKEN_URL, {
    method: 'POST',
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${body}.${signature}` }),
  });
  const json = await response.json().catch(() => ({}));
  if (!response.ok || !json.access_token) {
    throw new Error(`Google nie wydal tokenu (HTTP ${response.status}): ${json.error ?? ''} ${json.error_description ?? ''}`.trim());
  }
  if (inActions) console.log(`::add-mask::${json.access_token}`);
  return json.access_token;
}

async function call(token, method, path, body, type) {
  const response = await fetch(`${API}${path}`, {
    method, body, headers: { Authorization: `Bearer ${token}`, ...(type ? { 'Content-Type': type } : {}) },
  });
  const text = await response.text();
  let json = {};
  try { json = text ? JSON.parse(text) : {}; } catch { /* odpowiedz spoza API */ }
  if (!response.ok) {
    const details = json.error?.details ? ` ${JSON.stringify(json.error.details)}` : '';
    throw new Error(`Chrome Web Store HTTP ${response.status}: ${json.error?.message ?? text.slice(0, 300)}${details}`);
  }
  return json;
}

const revision = r => r ? { state: r.state ?? '?', version: r.distributionChannels?.[0]?.crxVersion ?? '?' } : null;
const describe = (label, r) => `${label}: ${r ? `${r.version} (${r.state})` : 'brak'}`;

async function main() {
  const [argument] = process.argv.slice(2);
  if (!argument) throw new Error('Podaj --status albo sciezke do paczki ZIP.');
  const readOnly = argument === '--status';
  const item = `publishers/${need('CWS_PUBLISHER_ID')}/items/${need('CWS_EXTENSION_ID')}`;

  const token = await accessToken('https://www.googleapis.com/auth/chromewebstore');
  const status = () => call(token, 'GET', `/v2/${item}:fetchStatus`);

  const before = await status();
  const published = revision(before.publishedItemRevisionStatus);
  const submitted = revision(before.submittedItemRevisionStatus);
  notice(`${describe('w sklepie', published)}; ${describe('zgloszona', submitted)}` +
    `${before.takenDown ? '; ZDJETA ze sklepu' : ''}${before.warned ? '; OSTRZEZENIE — sprawdz panel' : ''}`);
  if (readOnly) return;

  const version = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')).version;
  // Ponowienie joba po sukcesie nie moze wyslac tej samej wersji drugi raz
  if (published?.version === version) { notice(`Wersja ${version} jest juz w sklepie.`); return; }
  if (submitted?.state === 'PENDING_REVIEW') {
    if (submitted.version === version) { notice(`Wersja ${version} juz czeka na sprawdzenie.`); return; }
    throw new Error(`Wersja ${submitted.version} jest jeszcze w sprawdzaniu. Ponow ten job, gdy Google ja zatwierdzi.`);
  }

  let upload = await call(token, 'POST', `/upload/v2/${item}:upload`, readFileSync(argument), 'application/zip');
  let state = upload.uploadState ?? '';
  for (let i = 0; /IN_PROGRESS$/.test(state) && i < POLL_LIMIT; i++) {
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
    state = (await status()).lastAsyncUploadState ?? state;
  }
  if (!/SUCCEEDED$/.test(state)) throw new Error(`Sklep nie przyjal paczki (stan: ${state || 'nieznany'}).`);
  if (upload.crxVersion && upload.crxVersion !== version) {
    throw new Error(`Paczka ma wersje ${upload.crxVersion}, oczekiwano ${version}. Nie zglaszam do sprawdzenia.`);
  }

  const result = await call(token, 'POST', `/v2/${item}:publish`, '{}', 'application/json');
  for (const w of result.warningInfo?.warnings ?? []) notice(`Ostrzezenie sklepu: ${w.reason} — ${w.description}`);
  if (!['PENDING_REVIEW', 'PUBLISHED'].includes(result.state)) {
    throw new Error(`Nieoczekiwany stan po zgloszeniu: ${result.state ?? 'brak'}. Sprawdz panel dewelopera.`);
  }
  notice(`Wersja ${version} wyslana do Chrome Web Store: ${result.state}.`);
}

main().catch(err => {
  console.log(inActions ? `::error title=Chrome Web Store::${escape(err.message)}` : `BLAD: ${err.message}`);
  process.exitCode = 1;
});

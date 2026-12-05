# browser-agent-bridge

Server lokal ringan (Node 20+, TypeScript strict, Fastify, `playwright-core` via CDP) yang mengubah web chat AI di profile Chrome khusus menjadi endpoint **OpenAI-compatible** untuk 9router / coding agent.

> **PERINGATAN ToS**: Otomasi UI web AI dapat melanggar Terms of Service penyedia layanan. Gunakan **akun khusus yang siap dikorbankan** dan hanya untuk penggunaan lokal pribadi. Bridge tidak mengotomasi login dan tidak menyimpan kata sandi.

## Fitur Utama
- **OpenAI-Compatible API**: `POST /v1/chat/completions` (SSE streaming & non-stream), `GET /v1/models`, `GET /health`, `GET /metrics`.
- **Custom Provider Tanpa Rebuild**: Semua selector berlapis ada di `src/providers/selectors.json` (bisa override dengan `selectors.json` di root atau `SELECTORS_PATH`).
- **Session Hybrid & Compaction**: Fingerprint riwayat mengirim delta saja bila sesi cocok; otomatis compaction + cache ringkasan saat >70% jendela konteks.
- **Limit Detection & Model Fallback**: Deteksi banner ID/EN, input disabled, HTTP 429; simpan cooldown di `state.json` (atomic write) dan fallback ke model lebih kecil otomatis (`auto`), atau kembalikan `429 + Retry-After` agar 9router fallback ke provider lain.
- **Emulasi Tool Calling**: Protokol ringkas `<<CALL>>...<<END>>` (disisipkan sekali per chat baru), parser toleran + light JSON repair + retry 1x.
- **Keamanan**: Bind `127.0.0.1` saja, Bearer auth timing-safe dari `.env`, tolak `Host`/`Origin` asing, redaksi header/cookie sensitif, prompt tidak di-log kecuali `LOG_PROMPTS=1`.

## Cara Pakai Cepat (Windows)
1. Salin `.env.example` → `.env`, isi `BRIDGE_API_KEY`, `CUSTOM_PROVIDER_URL`, dan `CHROME_PROFILE_DIR` (jika pakai subfolder di `profiles/`).
2. Jalankan:
   ```powershell
   .\setup.bat
   ```
   *(Menjalankan Chrome + server dalam satu proses; tutup Chrome atau tekan `Ctrl+C` untuk menutup semuanya.)*

### Perintah CLI Manual
```bash
npm run cli -- login          # Buka Chrome headful (login / verifikasi manual)
npm run cli -- launch-chrome  # Buka Chrome headless dengan CDP 127.0.0.1
npm run cli -- doctor         # Cek Chrome, CDP, login, selector, "balas OK", dry-run limit
npm run dev                   # Jalankan server bridge (127.0.0.1:PORT)
```

## Contoh Konfigurasi 9router
Tambahkan **Custom OpenAI-Compatible Provider** di 9router:
- **Base URL**: `http://127.0.0.1:3099/v1`
- **API Key**: nilai `BRIDGE_API_KEY` dari `.env`
- **Model ID**: `auto` *(atau model eksplisit dari `selectors.json`, mis. `default-large`)*

```json
{
  "name": "browser-agent-bridge",
  "type": "openai-compatible",
  "baseUrl": "http://127.0.0.1:3099/v1",
  "apiKey": "isi-sesuai-BRIDGE_API_KEY",
  "models": ["auto", "default-large", "default-small"]
}
```

## Tes
```bash
npm run typecheck
npm test
```

import { launchWithProfile, isProfileExists } from './profileManager.js';

const DEFAULT_PROFILE = 'bukand365@gmail.com';
const DEFAULT_URL = 'http://localhost:20128/dashboard/providers';

const [PROFILE_NAME = DEFAULT_PROFILE, TARGET_URL = DEFAULT_URL] = process.argv.slice(2);

async function run() {
  if (!isProfileExists(PROFILE_NAME)) {
    console.error(`Profil "${PROFILE_NAME}" belum ada! Jalankan "npm run create" terlebih dahulu.`);
    process.exit(1);
  }

  const { browser, page } = await launchWithProfile(PROFILE_NAME);

  browser.on('disconnected', () => {
    console.log(`[SELESAI] Browser ditutup. State profil "${PROFILE_NAME}" berhasil disimpan.`);
    process.exit(0);
  });

  try {
    await page.goto(TARGET_URL, {
      waitUntil: 'domcontentloaded',
      timeout: 15000
    });

    console.log('Berhasil membuka halaman dengan sesi tersimpan!');
    console.log('Judul Halaman:', await page.title());
  } catch (err) {
    console.warn(`[PERINGATAN] Gagal memuat ${TARGET_URL}: ${err.message}`);
    console.warn('Pastikan service target sudah berjalan, atau navigasikan manual di browser.');
  }

  console.log('Biarkan terbuka untuk digunakan. Tutup jendela browser jika sudah selesai.');
}

run().catch((err) => {
  console.error('[ERROR FATAL]', err);
  process.exit(1);
});
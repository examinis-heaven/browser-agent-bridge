import { launchWithProfile, isProfileExists } from './profileManager.js';

const DEFAULT_PROFILE = 'bukand365@gmail.com';
const DEFAULT_URL =
  'https://accounts.google.com/v3/signin/identifier?continue=https://accounts.google.com/signin/chrome/sync/finish?est%3DAJD7mipquNdg7PL3ub-48rcLGxzv8u6TftcY8xJD1A4nBJUBZ2C87nnaDHL7APOUX5cfWA8uwwfemM7c0M01QKU%26continue%3Dhttps://www.google.com/&flow=history_opt_in&ssp=1&theme=mn&flowName=GlifDesktopChromeSync&dsh=S1529429051:1794844869653767';

const [PROFILE_NAME = DEFAULT_PROFILE, TARGET_URL = DEFAULT_URL] = process.argv.slice(2);

async function run() {
  if (isProfileExists(PROFILE_NAME)) {
    console.warn(`[BATAL] Profil "${PROFILE_NAME}" sudah ada!`);
    console.warn('Gunakan script reuse (2-reuse-profile.js) untuk membuka profil ini.');
    process.exit(0);
  }

  const { browser, page, isNewProfile } = await launchWithProfile(PROFILE_NAME);

  browser.on('disconnected', () => {
    console.log(`[SELESAI] Profil "${PROFILE_NAME}" berhasil disimpan.`);
    process.exit(0);
  });

  if (isNewProfile) {
    console.log('Silakan login ke akun Google di jendela browser...');
    console.log('Tutup jendela browser secara manual jika sudah selesai login.');
  }

  await page.goto(TARGET_URL, { waitUntil: 'domcontentloaded' });
}

run().catch((err) => {
  console.error('[ERROR]', err);
  process.exit(1);
});
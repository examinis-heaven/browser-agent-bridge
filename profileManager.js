import puppeteer from 'puppeteer';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const USER_DATA_DIR = path.join(__dirname, 'profiles');
const LOCK_FILES = ['SingletonLock', 'SingletonCookie', 'SingletonSocket'];

export function getProfilePath(profileName) {
  return path.join(USER_DATA_DIR, profileName);
}

/**
 * Mengecek apakah profil sudah pernah dibuat sebelumnya
 */
export function isProfileExists(profileName) {
  return fs.existsSync(getProfilePath(profileName));
}

/**
 * Menghapus file lock yang tertinggal jika Chrome crash sebelumnya
 */
function cleanStaleLocks() {
  for (const file of LOCK_FILES) {
    try {
      fs.rmSync(path.join(USER_DATA_DIR, file), { force: true });
    } catch {
      // Abaikan jika file sedang aktif digunakan
    }
  }
}

/**
 * Meluncurkan Chrome dengan profil spesifik (Generate baru jika belum ada, Reuse jika sudah ada)
 */
export async function launchWithProfile(profileName, options = {}) {
  const { headless = false, args: customArgs = [], ...restOptions } = options;
  const profilePath = getProfilePath(profileName);
  const exists = isProfileExists(profileName);

  if (!exists) {
    fs.mkdirSync(profilePath, { recursive: true });
    console.log(`[PROFILE] Membuat profil baru: "${profileName}"`);
  } else {
    console.log(`[PROFILE] Menggunakan ulang profil: "${profileName}"`);
    cleanStaleLocks();
  }

  const browser = await puppeteer.launch({
    channel: 'chrome',
    headless,
    userDataDir: USER_DATA_DIR,
    defaultViewport: null,
    args: [
      `--profile-directory=${profileName}`,
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-blink-features=AutomationControlled',
      '--start-maximized',
      ...customArgs
    ],
    ...restOptions
  });

  const [page = await browser.newPage()] = await browser.pages();

  return { browser, page, isNewProfile: !exists, profilePath };
}
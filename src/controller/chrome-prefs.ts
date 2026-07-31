// Browser-chrome suppression shared by BOTH shoot backends (mac real Chrome +
// Linux/container chromium). These are Chrome's own prompts — the "Save password?"
// bubble, the translate bar, notification permission asks, infobars — which fire
// on ANY site and overlay/hide the page on camera. Suppressing them is generic to
// every shoot, so it lives here and is applied identically in both controllers
// (not pasted into one launch path).
import fs from 'fs/promises';
import path from 'path';

// Launch flags that turn the prompts off at the feature level.
export const NO_PROMPT_FLAGS: string[] = [
  '--disable-features=Translate,TranslateUI,PasswordManagerOnboarding,AutofillServerCommunication,InfoBars',
  '--disable-save-password-bubble',
  '--disable-notifications',
  '--password-store=basic',
];

// Belt-and-braces: seed the profile's Preferences so the same prompts are off even
// where a flag is ignored by a given Chrome build. Written before launch.
export async function seedProfilePrefs(profileDir: string): Promise<void> {
  const dir = path.join(profileDir, 'Default');
  await fs.mkdir(dir, { recursive: true }).catch(() => {});
  const prefs = {
    credentials_enable_service: false,
    credentials_enable_autosignin: false,
    profile: {
      password_manager_enabled: false,
      default_content_setting_values: { notifications: 2 },
    },
    translate: { enabled: false },
    translate_blocked_languages: ['ru', 'kk', 'en'],
  };
  await fs.writeFile(path.join(dir, 'Preferences'), JSON.stringify(prefs)).catch(() => {});
}

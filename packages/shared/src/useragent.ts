/**
 * Server-side User-Agent parsing for reports (device category, browser, OS).
 *
 * Runs on the UA header the collector actually received (the same one bot filtering uses), so
 * results don't depend on SDK version. Order matters: many browsers embed "Chrome/" and
 * "Safari/" in their UA, and iOS UAs contain "like Mac OS X".
 *
 * iPadOS 13+ sends a desktop Mac UA that cannot be told apart on the server; the SDK detects it
 * (touch-capable "Mac") and reports device_type 'tablet', which `deviceHint` carries over.
 */

export interface ParsedUserAgent {
  device_type: 'desktop' | 'mobile' | 'tablet';
  browser: string;
  os: string;
}

const BROWSERS: [RegExp, string][] = [
  // In-app browsers first: they also carry Chrome/Safari tokens.
  [/\bLine\//i, 'line'],
  [/FBAN|FBAV|FB_IAB/, 'facebook'],
  [/Instagram/, 'instagram'],
  [/MicroMessenger/i, 'wechat'],
  [/Edg(e|A|iOS)?\//, 'edge'],
  [/OPR\/|Opera|OPiOS/, 'opera'],
  [/SamsungBrowser/, 'samsung'],
  [/YaBrowser/, 'yandex'],
  [/Vivaldi/, 'vivaldi'],
  [/UCBrowser/, 'uc'],
  [/CriOS\//, 'chrome'],
  [/FxiOS\//, 'firefox'],
  [/Firefox\//, 'firefox'],
  [/Chrome\/|Chromium\//, 'chrome'],
  [/Version\/[\d.]+.*Safari\//, 'safari'],
];

export function parseUserAgent(ua: string | null | undefined, deviceHint?: string | null): ParsedUserAgent {
  const s = ua ?? '';

  let browser = 'other';
  for (const [re, name] of BROWSERS) {
    if (re.test(s)) {
      browser = name;
      break;
    }
  }

  let os = 'other';
  if (/iPhone|iPod/.test(s)) os = 'ios';
  else if (/iPad/.test(s)) os = 'ipados';
  else if (/Windows NT|Windows Phone/.test(s)) os = 'windows';
  else if (/Android/.test(s)) os = 'android';
  else if (/CrOS/.test(s)) os = 'chromeos';
  else if (/Mac OS X|Macintosh/.test(s)) os = 'macos';
  else if (/Linux|X11/.test(s)) os = 'linux';

  let device_type: ParsedUserAgent['device_type'] = 'desktop';
  if (/iPad|Tablet|PlayBook|Silk\//.test(s) || (os === 'android' && !/Mobile/.test(s))) {
    device_type = 'tablet';
  } else if (/iPhone|iPod|Mobile|Windows Phone/.test(s)) {
    device_type = 'mobile';
  }

  // iPadOS desktop-class UA ("Macintosh") flagged as a tablet by the SDK.
  if (os === 'macos' && deviceHint === 'tablet') {
    os = 'ipados';
    device_type = 'tablet';
  }

  return { device_type, browser, os };
}

/**
 * Device categories for reports (PC, Mac, iPhone, iPad, Android phone/tablet), derived from the
 * stored device_type + os at query time, so the rule can change without rewriting history.
 * Order is the display (and chart color) order.
 */
export const DEVICE_CATEGORIES = ['pc', 'mac', 'iphone', 'ipad', 'android_phone', 'android_tablet', 'other'] as const;
export type DeviceCategory = (typeof DEVICE_CATEGORIES)[number];

export function isDeviceCategory(value: unknown): value is DeviceCategory {
  return typeof value === 'string' && (DEVICE_CATEGORIES as readonly string[]).includes(value);
}

/** SQL expression mapping device_type/os columns to a DeviceCategory (columns are trusted names). */
export function deviceCategorySql(deviceCol = 'device_type', osCol = 'os'): string {
  return `CASE
    WHEN ${deviceCol} = 'desktop' AND ${osCol} = 'windows' THEN 'pc'
    WHEN ${deviceCol} = 'desktop' AND ${osCol} = 'macos' THEN 'mac'
    WHEN ${deviceCol} = 'mobile' AND ${osCol} = 'ios' THEN 'iphone'
    WHEN ${deviceCol} = 'tablet' AND ${osCol} IN ('ipados', 'ios') THEN 'ipad'
    WHEN ${deviceCol} = 'mobile' AND ${osCol} = 'android' THEN 'android_phone'
    WHEN ${deviceCol} = 'tablet' AND ${osCol} = 'android' THEN 'android_tablet'
    ELSE 'other'
  END`;
}

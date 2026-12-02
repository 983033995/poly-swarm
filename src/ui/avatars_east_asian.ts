import type { EastAsianAvatarId } from "../shared/avatars.js";

function svgUri(svg: string): string {
  return "data:image/svg+xml," + encodeURIComponent(svg.replace(/\s+/g, " ").trim());
}

const RUOLAN_URI = svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
  <defs>
    <radialGradient id="rl-bg" cx="38%" cy="32%" r="72%">
      <stop offset="0%" stop-color="#f7f4ee"/>
      <stop offset="55%" stop-color="#dce4ef"/>
      <stop offset="100%" stop-color="#b8c8df"/>
    </radialGradient>
    <radialGradient id="rl-skin" cx="44%" cy="38%" r="62%">
      <stop offset="0%" stop-color="#ffe8d8"/>
      <stop offset="72%" stop-color="#f5ccb3"/>
      <stop offset="100%" stop-color="#e2af92"/>
    </radialGradient>
    <linearGradient id="rl-hair" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3c3442"/>
      <stop offset="55%" stop-color="#26212c"/>
      <stop offset="100%" stop-color="#19161e"/>
    </linearGradient>
    <linearGradient id="rl-blazer" x1="0" y1="0" x2="0.8" y2="1">
      <stop offset="0%" stop-color="#ece3d5"/>
      <stop offset="100%" stop-color="#c9bba8"/>
    </linearGradient>
    <linearGradient id="rl-blouse" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#6999a1"/>
      <stop offset="100%" stop-color="#457179"/>
    </linearGradient>
  </defs>
  <rect width="120" height="120" fill="url(#rl-bg)"/>
  <circle cx="42" cy="34" r="32" fill="#ffffff" opacity=".32"/>
  <path d="M29 58c-2 18 2 35 9 43h44c7-8 11-25 9-43-1-20-12-36-31-36s-30 16-31 36z" fill="url(#rl-hair)"/>
  <path d="M22 122c3-22 16-34 38-34s35 12 38 34z" fill="url(#rl-blazer)"/>
  <path d="M44 90l16 26 16-26c-10-3-22-3-32 0z" fill="url(#rl-blouse)"/>
  <path d="M40 89l10 27-16-14zm40 0l-10 27 16-14z" fill="#dfd4c4" stroke="#b9a993" stroke-width=".9"/>
  <circle cx="48" cy="103" r="2.2" fill="#d9b262"/>
  <rect x="53" y="72" width="14" height="20" rx="6" fill="#e5b397"/>
  <path d="M53 76c4 4 10 4 14 0v5c-4 3-10 3-14 0z" fill="#d59d7f" opacity=".65"/>
  <ellipse cx="38" cy="59" rx="4.2" ry="5.5" fill="#f1c0a5"/>
  <ellipse cx="82" cy="59" rx="4.2" ry="5.5" fill="#f1c0a5"/>
  <circle cx="38" cy="64" r="2.1" fill="#fffaf2" stroke="#d5c6ae" stroke-width=".7"/>
  <circle cx="82" cy="64" r="2.1" fill="#fffaf2" stroke="#d5c6ae" stroke-width=".7"/>
  <path d="M40 50c0-15 9-24 20-24s20 9 20 24c0 17-8 29-20 29s-20-12-20-29z" fill="url(#rl-skin)"/>
  <ellipse cx="46" cy="62" rx="4.5" ry="2.4" fill="#ef8f86" opacity=".28"/>
  <ellipse cx="74" cy="62" rx="4.5" ry="2.4" fill="#ef8f86" opacity=".28"/>
  <path d="M44 48c3-2 7-2 10 0M66 48c3-2 7-2 10 0" fill="none" stroke="#2d2633" stroke-width="1.9" stroke-linecap="round"/>
  <ellipse cx="49" cy="55" rx="2.7" ry="2.4" fill="#231d29"/>
  <ellipse cx="71" cy="55" rx="2.7" ry="2.4" fill="#231d29"/>
  <circle cx="50" cy="54" r=".9" fill="#ffffff"/>
  <circle cx="72" cy="54" r=".9" fill="#ffffff"/>
  <path d="M59 60c-1 2.2.2 3.2 1.8 3.2" fill="none" stroke="#c88f73" stroke-width="1.4" stroke-linecap="round"/>
  <path d="M55 68.5c3 2.5 7 2.5 10 0" fill="none" stroke="#b9675d" stroke-width="1.9" stroke-linecap="round"/>
  <g fill="rgba(255,255,255,0.22)" stroke="#c79b4b" stroke-width="1.6">
    <path d="M41.5 52.5l4-2.5h7.5l3.2 2.5-.5 6-3 2.8h-8l-3.2-2.8z"/>
    <path d="M63.8 52.5l3.2-2.5h7.5l4 2.5v6l-3.2 2.8h-8l-3-2.8z"/>
  </g>
  <path d="M56.2 53.6h7.6M38.5 54l3-1m40 1l-3-1" fill="none" stroke="#c79b4b" stroke-width="1.5" stroke-linecap="round"/>
  <path d="M44 53l3.5 5.5M67 53l3.5 5.5" stroke="#ffffff" stroke-width="1" opacity=".55" stroke-linecap="round"/>
  <path d="M32 54c-1-17 11-34 29-34 17 0 28 14 27 33-4-11-11-17-21-20-8 10-21 15-35 21z" fill="url(#rl-hair)"/>
  <path d="M41 28c9-6 23-6 33 1" fill="none" stroke="#6f6278" stroke-width="2.2" stroke-linecap="round" opacity=".5"/>
  <path d="M34 55c-2 11 1 20 5 25M86 55c2 11-1 20-5 25" fill="none" stroke="#2d2534" stroke-width="3.2" stroke-linecap="round"/>
</svg>
`);

const ZIMO_URI = svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
  <defs>
    <radialGradient id="zm-bg" cx="38%" cy="30%" r="72%">
      <stop offset="0%" stop-color="#f2f9f7"/>
      <stop offset="56%" stop-color="#cde8e1"/>
      <stop offset="100%" stop-color="#9ecbc0"/>
    </radialGradient>
    <radialGradient id="zm-skin" cx="45%" cy="38%" r="62%">
      <stop offset="0%" stop-color="#fce2cc"/>
      <stop offset="72%" stop-color="#edc09e"/>
      <stop offset="100%" stop-color="#d59d7a"/>
    </radialGradient>
    <linearGradient id="zm-hair" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#2c3343"/>
      <stop offset="55%" stop-color="#1b1f29"/>
      <stop offset="100%" stop-color="#11141b"/>
    </linearGradient>
    <linearGradient id="zm-jacket" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#3d4554"/>
      <stop offset="100%" stop-color="#222833"/>
    </linearGradient>
  </defs>
  <rect width="120" height="120" fill="url(#zm-bg)"/>
  <circle cx="42" cy="34" r="30" fill="#ffffff" opacity=".36"/>
  <path d="M20 122c3-21 17-34 40-34s37 13 40 34z" fill="url(#zm-jacket)"/>
  <path d="M41 90c5-4 33-4 38 0l-5 32H46z" fill="#e2e7ed"/>
  <path d="M40 90l11 32H34zm40 0l-11 32h17z" fill="url(#zm-jacket)"/>
  <path d="M45 91l8 31h4l-7-31zm30 0l-8 31h-4l7-31z" fill="#1f766f"/>
  <rect x="52" y="73" width="16" height="19" rx="7" fill="#dfb08e"/>
  <path d="M52 77c5 4 11 4 16 0v5c-5 3-11 3-16 0z" fill="#c7916f" opacity=".6"/>
  <ellipse cx="37" cy="58" rx="4" ry="5.5" fill="#e8b896"/>
  <ellipse cx="83" cy="58" rx="4" ry="5.5" fill="#e8b896"/>
  <path d="M39 49c0-15 9-24 21-24s21 9 21 24c0 15-8 29-21 30-13-1-21-15-21-30z" fill="url(#zm-skin)"/>
  <path d="M43 47l11-1.5M66 45.5l11 1.5" fill="none" stroke="#1b1f28" stroke-width="2.3" stroke-linecap="round"/>
  <ellipse cx="49" cy="54.5" rx="2.7" ry="2.2" fill="#181c24"/>
  <ellipse cx="71" cy="54.5" rx="2.7" ry="2.2" fill="#181c24"/>
  <circle cx="50" cy="53.7" r=".9" fill="#ffffff"/>
  <circle cx="72" cy="53.7" r=".9" fill="#ffffff"/>
  <path d="M59.5 59.5v3.2l2 .6" fill="none" stroke="#bf8768" stroke-width="1.4" stroke-linecap="round"/>
  <path d="M54.5 68.5c4 2.2 8.5 1.8 11.5-.5" fill="none" stroke="#9d584b" stroke-width="1.9" stroke-linecap="round"/>
  <rect x="41.5" y="50" width="15" height="9.5" rx="2.6" fill="rgba(255,255,255,0.16)" stroke="#232833" stroke-width="2"/>
  <rect x="63.5" y="50" width="15" height="9.5" rx="2.6" fill="rgba(255,255,255,0.16)" stroke="#232833" stroke-width="2"/>
  <path d="M56.5 53h7M38 52.5h3.5m37 0H82" stroke="#232833" stroke-width="2" stroke-linecap="round"/>
  <path d="M44 51.5l3.5 6.5M66 51.5l3.5 6.5" stroke="#ffffff" stroke-width="1.1" opacity=".55" stroke-linecap="round"/>
  <path d="M35 53c-2-19 10-35 26-35 15 0 27 11 25 32-3-8-7-14-12-16-4 7-10 10-16 11l3-6c-7 5-16 8-26 14z" fill="url(#zm-hair)"/>
  <path d="M44 25c8-4 20-4 28 2" fill="none" stroke="#5c6b86" stroke-width="2" stroke-linecap="round" opacity=".5"/>
</svg>
`);

const XIAOMAN_URI = svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
  <defs>
    <radialGradient id="xm-bg" cx="40%" cy="32%" r="72%">
      <stop offset="0%" stop-color="#fff8f0"/>
      <stop offset="56%" stop-color="#f9dec9"/>
      <stop offset="100%" stop-color="#ecc0a2"/>
    </radialGradient>
    <radialGradient id="xm-skin" cx="44%" cy="38%" r="62%">
      <stop offset="0%" stop-color="#ffecde"/>
      <stop offset="72%" stop-color="#f7cfb6"/>
      <stop offset="100%" stop-color="#e5ae8f"/>
    </radialGradient>
    <linearGradient id="xm-hair" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#764b3a"/>
      <stop offset="55%" stop-color="#513227"/>
      <stop offset="100%" stop-color="#3a2219"/>
    </linearGradient>
    <linearGradient id="xm-vest" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0%" stop-color="#fbf7f1"/>
      <stop offset="100%" stop-color="#e5dacb"/>
    </linearGradient>
  </defs>
  <rect width="120" height="120" fill="url(#xm-bg)"/>
  <circle cx="44" cy="36" r="31" fill="#ffffff" opacity=".4"/>
  <ellipse cx="60" cy="19" rx="13" ry="9" fill="url(#xm-hair)"/>
  <path d="M47 22c4 3 22 3 26 0" fill="none" stroke="#df6d52" stroke-width="4" stroke-linecap="round"/>
  <path d="M31 54c-3 18 0 31 8 36h42c8-5 11-18 8-36-2-18-13-30-29-30S33 36 31 54z" fill="url(#xm-hair)"/>
  <path d="M21 122c3-21 16-33 39-33s36 12 39 33z" fill="url(#xm-vest)"/>
  <path d="M44 90l16 24 16-24z" fill="#e5a649"/>
  <path d="M43 90l17 26 17-26" fill="none" stroke="#c85a32" stroke-width="2.4" stroke-linejoin="round"/>
  <rect x="53" y="73" width="14" height="19" rx="6" fill="#edb99d"/>
  <path d="M35 88c2 15 11 23 25 23s23-8 25-23" fill="none" stroke="#f5f0e8" stroke-width="4.5" stroke-linecap="round"/>
  <rect x="31" y="84" width="9" height="15" rx="4.5" fill="#d97757" stroke="#f8f3ec" stroke-width="1.4"/>
  <rect x="80" y="84" width="9" height="15" rx="4.5" fill="#d97757" stroke="#f8f3ec" stroke-width="1.4"/>
  <ellipse cx="38" cy="59" rx="4.2" ry="5.2" fill="#f3c1a6"/>
  <ellipse cx="82" cy="59" rx="4.2" ry="5.2" fill="#f3c1a6"/>
  <path d="M40 52c0-14 9-23 20-23s20 9 20 23c0 16-8 26-20 26s-20-10-20-26z" fill="url(#xm-skin)"/>
  <ellipse cx="45.5" cy="61.5" rx="5.2" ry="2.8" fill="#f07f76" opacity=".36"/>
  <ellipse cx="74.5" cy="61.5" rx="5.2" ry="2.8" fill="#f07f76" opacity=".36"/>
  <path d="M45 49c2.8-1.8 6.5-1.8 9.2 0M65.8 49c2.7-1.8 6.4-1.8 9.2 0" fill="none" stroke="#4b2f25" stroke-width="1.8" stroke-linecap="round"/>
  <path d="M46 56.5c2-2.6 5.2-2.6 7.2 0M66.8 56.5c2-2.6 5.2-2.6 7.2 0" fill="none" stroke="#2c1d18" stroke-width="2.3" stroke-linecap="round"/>
  <path d="M59.5 60.5c-.5 1.8.6 2.6 1.8 2.4" fill="none" stroke="#cb8e71" stroke-width="1.3" stroke-linecap="round"/>
  <path d="M54 67.5c3.5 3.6 8.5 3.6 12 0" fill="#fff7f2" stroke="#c86557" stroke-width="1.6" stroke-linecap="round"/>
  <path d="M35 51c1-17 11-27 25-27s24 10 25 27c-5-7-9-11-14-12l-3 7c-3-4-7-6-11-6l-4 7c-3-4-7-6-11-5l-7 9z" fill="url(#xm-hair)"/>
  <path d="M39 43l7-3M40 46.5l6.5-2.6" stroke="#f0be59" stroke-width="2" stroke-linecap="round"/>
  <path d="M53 16c4-2 10-2 14 0" fill="none" stroke="#9e6d57" stroke-width="1.8" stroke-linecap="round" opacity=".55"/>
</svg>
`);

const ACHE_URI = svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
  <defs>
    <radialGradient id="ac-bg" cx="38%" cy="32%" r="72%">
      <stop offset="0%" stop-color="#f6f4fc"/>
      <stop offset="56%" stop-color="#dfd8f0"/>
      <stop offset="100%" stop-color="#bfb3db"/>
    </radialGradient>
    <radialGradient id="ac-skin" cx="45%" cy="38%" r="62%">
      <stop offset="0%" stop-color="#fce9dc"/>
      <stop offset="74%" stop-color="#efd0bc"/>
      <stop offset="100%" stop-color="#d7af98"/>
    </radialGradient>
    <linearGradient id="ac-hair" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#353d5c"/>
      <stop offset="58%" stop-color="#202436"/>
      <stop offset="100%" stop-color="#141724"/>
    </linearGradient>
    <linearGradient id="ac-coat" x1="0" y1="0" x2="0.6" y2="1">
      <stop offset="0%" stop-color="#dbd3cb"/>
      <stop offset="100%" stop-color="#b9afa6"/>
    </linearGradient>
  </defs>
  <rect width="120" height="120" fill="url(#ac-bg)"/>
  <circle cx="42" cy="34" r="30" fill="#ffffff" opacity=".36"/>
  <path d="M30 56c-3 18 1 32 7 37h46c6-5 10-19 7-37-2-20-13-34-30-34S32 36 30 56z" fill="url(#ac-hair)"/>
  <path d="M21 122c3-22 17-34 39-34s36 12 39 34z" fill="url(#ac-coat)"/>
  <path d="M44 88h32l-4 34H48z" fill="#4f405f"/>
  <rect x="51" y="75" width="18" height="18" rx="6" fill="#423451"/>
  <path d="M40 90l11 32H34zm40 0l-11 32h17z" fill="#cfc6bd" stroke="#a69c93" stroke-width=".9"/>
  <ellipse cx="38" cy="59" rx="3.8" ry="5.2" fill="#e6c3ae"/>
  <ellipse cx="82" cy="59" rx="3.8" ry="5.2" fill="#e6c3ae"/>
  <circle cx="37.5" cy="63" r="1.7" fill="none" stroke="#c8d3e3" stroke-width="1.3"/>
  <path d="M40 50c0-14 9-23 20-23s20 9 20 23c0 16-8 29-20 29s-20-13-20-29z" fill="url(#ac-skin)"/>
  <path d="M44 48.5h9.5M66.5 48.5H76" fill="none" stroke="#222638" stroke-width="1.7" stroke-linecap="round"/>
  <ellipse cx="49" cy="55" rx="2.6" ry="2.1" fill="#1d2130"/>
  <ellipse cx="71" cy="55" rx="2.6" ry="2.1" fill="#1d2130"/>
  <circle cx="49.8" cy="54.2" r=".85" fill="#ffffff"/>
  <circle cx="71.8" cy="54.2" r=".85" fill="#ffffff"/>
  <path d="M59.5 60.5v3l1.6.5" fill="none" stroke="#be927a" stroke-width="1.3" stroke-linecap="round"/>
  <path d="M55.5 69c3 1.4 6 1.4 9 0" fill="none" stroke="#a66960" stroke-width="1.6" stroke-linecap="round"/>
  <circle cx="49" cy="55" r="7.5" fill="rgba(255,255,255,0.14)" stroke="#a8b4c9" stroke-width="1.3"/>
  <circle cx="71" cy="55" r="7.5" fill="rgba(255,255,255,0.14)" stroke="#a8b4c9" stroke-width="1.3"/>
  <path d="M56.5 54.5h7M38 54l3.5-.4m37 0l3.5.4" stroke="#a8b4c9" stroke-width="1.3" stroke-linecap="round"/>
  <path d="M33 52c0-18 11-32 27-32s27 14 27 32c-5-12-13-20-25-24-2 9-4 14-8 19-1-5-1-9-1-13-6 7-13 12-20 18z" fill="url(#ac-hair)"/>
  <path d="M62 28c6 6 14 13 21 20" fill="none" stroke="#6d7aa8" stroke-width="1.8" stroke-linecap="round" opacity=".45"/>
</svg>
`);

const MINGYUAN_URI = svgUri(`
<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120">
  <defs>
    <radialGradient id="my-bg" cx="38%" cy="32%" r="72%">
      <stop offset="0%" stop-color="#fbf7ef"/>
      <stop offset="56%" stop-color="#eadfce"/>
      <stop offset="100%" stop-color="#d2c1a9"/>
    </radialGradient>
    <radialGradient id="my-skin" cx="44%" cy="38%" r="62%">
      <stop offset="0%" stop-color="#f7dac2"/>
      <stop offset="72%" stop-color="#e5b896"/>
      <stop offset="100%" stop-color="#ca9572"/>
    </radialGradient>
    <linearGradient id="my-hair" x1="0" y1="0" x2="1" y2="1">
      <stop offset="0%" stop-color="#484e5c"/>
      <stop offset="60%" stop-color="#2b303a"/>
      <stop offset="100%" stop-color="#1d2027"/>
    </linearGradient>
    <linearGradient id="my-suit" x1="0" y1="0" x2="0.8" y2="1">
      <stop offset="0%" stop-color="#2d4160"/>
      <stop offset="100%" stop-color="#1a273c"/>
    </linearGradient>
  </defs>
  <rect width="120" height="120" fill="url(#my-bg)"/>
  <circle cx="42" cy="34" r="30" fill="#ffffff" opacity=".36"/>
  <path d="M18 122c3-22 18-35 42-35s39 13 42 35z" fill="url(#my-suit)"/>
  <path d="M46 89l14 27 14-27z" fill="#e1ecf7"/>
  <path d="M56 91h8l-1.5 29h-5z" fill="#8b3f33"/>
  <path d="M41 88l12 29-17-14zm38 0l-12 29 17-14z" fill="#23344f" stroke="#162235" stroke-width=".9"/>
  <rect x="51" y="73" width="18" height="19" rx="7" fill="#d7a481"/>
  <path d="M51 77c5 4 13 4 18 0v5c-5 3-13 3-18 0z" fill="#be8966" opacity=".6"/>
  <ellipse cx="36.5" cy="58" rx="4.2" ry="5.6" fill="#dfb08e"/>
  <ellipse cx="83.5" cy="58" rx="4.2" ry="5.6" fill="#dfb08e"/>
  <path d="M38 50c0-15 9-25 22-25s22 10 22 25c0 16-8 29-22 29s-22-13-22-29z" fill="url(#my-skin)"/>
  <path d="M43 47c3.5-1.5 7.5-1.5 11 0M66 47c3.5-1.5 7.5-1.5 11 0" fill="none" stroke="#363a44" stroke-width="2.2" stroke-linecap="round"/>
  <ellipse cx="48.5" cy="54.5" rx="2.6" ry="2.2" fill="#1e222b"/>
  <ellipse cx="71.5" cy="54.5" rx="2.6" ry="2.2" fill="#1e222b"/>
  <circle cx="49.3" cy="53.8" r=".85" fill="#ffffff"/>
  <circle cx="72.3" cy="53.8" r=".85" fill="#ffffff"/>
  <path d="M59 59.5v3.4l2.2.7" fill="none" stroke="#b87f60" stroke-width="1.5" stroke-linecap="round"/>
  <path d="M48 69c2 6 6 9 12 9s10-3 12-9c-2 2-5 3-12 3s-10-1-12-3z" fill="#505663" opacity=".82"/>
  <path d="M53.5 67.5c3.5 2 9.5 2 13 0" fill="none" stroke="#8b4d42" stroke-width="1.8" stroke-linecap="round"/>
  <g fill="rgba(255,255,255,0.16)">
    <rect x="41" y="50" width="15.5" height="10" rx="3" stroke="#c39a52" stroke-width="1.4"/>
    <rect x="63.5" y="50" width="15.5" height="10" rx="3" stroke="#c39a52" stroke-width="1.4"/>
  </g>
  <path d="M40.5 51.5c4-2 12-2 16 0M63.5 51.5c4-2 12-2 16 0" fill="none" stroke="#262220" stroke-width="2.5" stroke-linecap="round"/>
  <path d="M56.5 53h7M37.5 52.5h3.5m38 0h3.5" stroke="#c39a52" stroke-width="1.5" stroke-linecap="round"/>
  <path d="M36 52c-2-17 9-32 25-32 15 0 25 11 23 31-3-9-8-14-14-16-6 3-14 4-23 3-4 4-8 8-11 14z" fill="url(#my-hair)"/>
  <path d="M37 47c1-5 3-9 5-12M83 47c-1-5-3-9-5-12" stroke="#c2c9d4" stroke-width="2.4" stroke-linecap="round" opacity=".85"/>
  <path d="M46 25c8-4 19-4 27 1" fill="none" stroke="#7c8494" stroke-width="1.8" stroke-linecap="round" opacity=".55"/>
</svg>
`);

export const EAST_ASIAN_AVATAR_URIS: Record<EastAsianAvatarId, string> = {
  ruolan: RUOLAN_URI,
  zimo: ZIMO_URI,
  xiaoman: XIAOMAN_URI,
  ache: ACHE_URI,
  mingyuan: MINGYUAN_URI,
};

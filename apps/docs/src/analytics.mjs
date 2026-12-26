// Google Analytics 4 for the docs site. Everything tunable lives here.

// GA4 Measurement ID (direct gtag, no GTM).
export const MEASUREMENT_ID = "G-2DJCC0KS93";

// The only host that reports. Local previews of a production build stay silent.
export const ANALYTICS_HOST = "runbrownie.com";

// true: show the consent banner and keep analytics denied until the visitor accepts.
// false: no banner; analytics loads straight away with analytics_storage granted and the ad signals denied.
export const CONSENT_BANNER = true;

// localStorage key and values for the visitor's choice.
export const CONSENT_KEY = "bwn-consent";

// Analytics is loaded in production builds only (astro build), never in dev.
export const ANALYTICS_ENABLED = process.env.NODE_ENV === "production";

// Head tags for Starlight's `head` option.
// Basic consent mode: gtag.js is not loaded at all until the visitor accepts.
// The inline script defines window.bwnLoadAnalytics(); the banner calls it on Accept,
// and it runs straight away on later visits with a stored "granted".
export function analyticsHead() {
  if (!ANALYTICS_ENABLED) return [];
  const start = CONSENT_BANNER
    ? `try { if (localStorage.getItem(${JSON.stringify(CONSENT_KEY)}) === "granted") bwnLoadAnalytics(); } catch (e) {}`
    : "bwnLoadAnalytics();";
  const content = `window.dataLayer = window.dataLayer || [];
function gtag() { dataLayer.push(arguments); }
gtag("consent", "default", { ad_storage: "denied", ad_user_data: "denied", ad_personalization: "denied", analytics_storage: "denied" });
window.bwnLoadAnalytics = function () {
  if (location.hostname !== ${JSON.stringify(ANALYTICS_HOST)} || window.ofAnalyticsLoaded) return;
  window.ofAnalyticsLoaded = true;
  gtag("consent", "update", { analytics_storage: "granted" });
  gtag("js", new Date());
  gtag("config", ${JSON.stringify(MEASUREMENT_ID)});
  var s = document.createElement("script");
  s.async = true;
  s.src = "https://www.googletagmanager.com/gtag/js?id=${MEASUREMENT_ID}";
  document.head.appendChild(s);
};
${start}`;
  return [{ tag: "script", content }];
}

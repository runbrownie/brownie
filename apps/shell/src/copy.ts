// Every string the shell shows for adding a server (design §11). The CPO's ruling wins where the design says
// "Settings": the allowed app is set in the server's configuration.
import type { AddFailure } from "./lib/add-checks.ts";

export const ADD = {
  title: "Add a server",
  intro: "Enter the address of your Brownie server.",
  label: "Server address",
  placeholder: "brownie.example.com",
  note: "We'll connect over https.",
  continue: "Continue",
  checking: "Checking…",
  cancel: "Cancel",
  tryAgain: "Try again",
  useHttps: "Use https://host",
  openIt: "Open it",
  reloadToUpdate: "Reload to update",
  /** After a claimed add code (spec §5.3, the CPO's T13 guard): which account this device is signed in as. */
  claimed: (team: string, name: string, email: string) =>
    `Added ${team} · signed in as ${name} (${email}).`,
} as const;

export const FIRST_RUN = {
  title: "Add your Brownie server",
  intro:
    "Brownie runs on your own server. Enter its address to sign in here, alongside any other servers you use.",
  noServer: "Don't have a server yet?",
  setup: "Set one up",
  invite: "Got an invite? Open the link you were sent; it goes to your server's page.",
} as const;

/** IndexedDB couldn't be opened or read: on start-up, and in the add checks' "already added" step. */
export const STORAGE_FAILED = "Can't open this app's storage. Reload and try again.";
export const RELOAD = "Reload";

/** Where "Set one up" goes. */
export const SETUP_DOCS_URL = "https://runbrownie.com/";

const openIn = (host: string) => `Open ${host}`;

export const OPEN_OWN_TAB = "Open in its own tab";
export const NOT_ALLOWED_HINT =
  "An admin can allow web.runbrownie.com in the server's configuration.";
const TOO_OLD_TITLE = "Update this server to use it in the app";

/** The trust bar over a frame (design §4.3, §11). */
export const TRUST_BAR = {
  signingIn: (name: string) => `Signing in to ${name}`,
  signedOut: (name: string) => `Signed out of ${name}`,
  cancel: "Cancel",
  waiting: "Waiting for the sign-in window…",
  blocked: "Your browser blocked the sign-in window. Allow pop-ups for this app, then try again.",
  tryAgain: "Try again",
} as const;

/** The app's own name: the phone header on the shell's pages. */
export const APP_NAME = "Brownie";

/** The phone switcher drawer (design §3.3): its title is RAIL.label; the close button's name is the platform's word. */
export const SWITCHER = { close: "Close" } as const;

/** The rail, its tooltips and the workspace menu (design §2.1, §11). */
export const RAIL = {
  label: "Workspaces",
  skip: "Skip to workspace",
  add: "Add a server",
  appSettings: "App settings",
  moreActions: "More actions",
  mute: "Mute notifications",
  unmute: "Unmute notifications",
  reload: "Reload",
  moveUp: "Move up",
  moveDown: "Move down",
  signOut: (name: string) => `Sign out of ${name}`,
  remove: (name: string) => `Remove ${name}…`,
  unread: (count: string) => `${count} unread`,
  state: {
    unreachable: "Can't reach it",
    signedOut: "Signed out",
    needsUpdate: "Needs an update",
    notAllowed: "Doesn't allow this app",
    muted: "Muted",
  },
} as const;

/** The app menu (design §2.5, §11): the rail's App settings and the phone switcher's footer. */
export const APP_MENU = {
  notifications: "Notifications",
  notificationsState: { on: "On", off: "Off", blocked: "Blocked", installFirst: "Install first" },
  theme: "Theme",
  system: "System",
  light: "Light",
  dark: "Dark",
  install: "Install app",
  about: "About",
  version: (app: string, contract: number) => `Brownie app ${app} · contract ${contract}`,
} as const;

/** The notify strip over the current frame (design §7.2, §11). */
export const NOTIFY_STRIP = {
  ask: (name: string) => `Get notified when agents need you in ${name}?`,
  turnOn: "Turn on",
  notNow: "Not now",
  /** In the browser on iOS, which only allows notifications for the installed app. */
  installFirst: "Install the app to get notifications.",
  install: "Install",
} as const;

/**
 * The iPhone "Add to Home Screen" how-to (the PWA design's sheet, reused): opened by the strip's Install where the
 * browser offered no install prompt, and by the Notifications sheet's "Show me how". Rows 1 and 2 are apps/web's
 * wording; row 3 is CPO-approved new (iOS gives the Home Screen app its own storage, so the server list is empty).
 */
export const ADD_TO_HOME = {
  title: "Add to Home Screen",
  description: "Three steps in Safari.",
  steps: [
    {
      title: "Tap Share",
      body: "In Safari, the square with an arrow, at the bottom of the screen.",
    },
    { title: "Choose Add to Home Screen", body: "Scroll down in the list if you don't see it." },
    {
      title: "Open Brownie from your Home Screen",
      body: "It starts empty: add your servers again, then turn on Notifications.",
    },
  ],
  done: "Done",
} as const;

/** The Notifications sheet (design §7.3, §11). The device help lines are the PWA design's wording. */
export const NOTIFICATIONS = {
  title: "Notifications",
  device: "This device",
  deviceSwitch: "Notify on this device",
  workspaces: "Workspaces",
  sendTest: "Send a test",
  mutedNote: "Muted workspaces don't send notifications or add to the badge.",
  whatYouGet: "What you get",
  whatYouGetBody:
    "Who needs you and how many, never what they wrote. Nothing for what you have open in front of you.",
  help: {
    off: "Get a notification when an agent writes to you or something needs you, even when Brownie is closed.",
    on: "On for this device.",
    blocked:
      "Blocked in your browser. Allow notifications for Brownie, then come back: this updates by itself.",
    blockedWhere: {
      ios: "Settings › Notifications › Brownie.",
      android: "Site settings › Notifications.",
      desktop: "Use the icon at the left of the address bar.",
    },
    installFirst: "iPhone only allows notifications for apps on the Home Screen.",
    unsupported: {
      insecure: "Notifications need a secure (https) connection.",
      "old-ios": "Update to iOS 16.4 or later to get notifications.",
      "no-push": "This browser can't send notifications.",
    },
  },
  // NEW: needs CPO OK (in neither design §11 nor the PWA design's help lines as the shell uses them; the first
  // three are the PWA design's own wording, kept so the two UIs read alike).
  turningOn: "Turning on…",
  failed: "Couldn't turn on notifications. Try again.",
  sending: "Sending…",
  testSent: "Sent. Nothing arrived? Check your device's notification settings.",
  testFailed: "Couldn't send the test. Try again.",
  /** The help line's button on iOS in the browser; it opens ADD_TO_HOME's drawer. CPO-approved new. */
  showMeHow: "Show me how",
  // NEW: needs CPO OK (accessible names)
  rowSwitch: (name: string) => `Notify, ${name}`,
  rowTest: (name: string) => `Send a test, ${name}`,
} as const;

/** The confirm before a workspace is removed (design §10, §11). `pending` is the button while it works. */
export const REMOVE = {
  title: (name: string) => `Remove ${name} from this app?`,
  body: "You'll be signed out here and stop getting its notifications. Nothing changes on the server, and you can add it again.",
  confirm: (name: string) => `Remove ${name}`,
  pending: "Removing…",
} as const;

/** The server signed in but this device refused to keep it (the store write failed). */
export const STORE_REFUSED =
  "Couldn't save this server on this device. It works until you close the app.";

/** The states drawn over a workspace's frame area (design §6, §11). Each is a line, a second line and actions. */
export const STATES = {
  loading: "Loading…",
  trying: "Trying…",
  checkAgain: "Check again",
  reload: "Reload",
  unreachable: {
    line: (name: string) => `Can't reach ${name}.`,
    second: (host: string) => `${host} didn't answer. Your other workspaces aren't affected.`,
  },
  offline: { line: (name: string) => `Can't reach ${name}.`, second: "You're offline." },
  tooOld: {
    line: TOO_OLD_TITLE,
    second: (name: string, version: string | undefined) =>
      `${name} runs ${version === undefined ? "a version of Brownie older than this app supports" : `Brownie ${version}, which is older than this app supports`}. An admin can update it. Until then it works in its own tab.`,
  },
  notAllowed: {
    line: (name: string) => `${name} doesn't allow this app`,
    second: NOT_ALLOWED_HINT,
  },
  needsNewerApp: { line: "This server needs a newer app", second: "Reload to update the app." },
} as const;

/**
 * A failure is either a sentence for the note line, or a block (checks 6, 7, 7b) with an action. A browser can't
 * tell a certificate error from an unreachable server, so both get the one unreachable sentence.
 */
export type FailureView =
  | { kind: "note"; text: string; retry?: boolean; useHttps?: string; openIt?: boolean }
  | {
      kind: "block";
      text: string;
      action: { kind: "link"; label: string } | { kind: "reload"; label: string };
    };

export function failureView(f: {
  failure: AddFailure;
  host?: string | undefined;
  suggestion?: string | undefined;
  serverVersion?: string | undefined;
}): FailureView {
  const host = f.host ?? "this server";
  switch (f.failure) {
    case "empty":
      return { kind: "note", text: "Enter your server's address." };
    case "invalid":
      return { kind: "note", text: "That doesn't look like an address. Try brownie.example.com." };
    case "not-https":
      return {
        kind: "note",
        text: "The app connects over https only.",
        ...(f.suggestion === undefined ? {} : { useHttps: f.suggestion }),
      };
    case "local":
      return {
        kind: "note",
        text: "Local and private addresses aren't supported yet. Use the server's public https address.",
      };
    case "offline":
      return { kind: "note", text: "You're offline.", retry: true };
    case "unreachable":
      return {
        kind: "note",
        text: `Can't reach ${host}. Check the address, and that the server is running.`,
        retry: true,
      };
    case "not-brownie":
      return { kind: "note", text: `${host} doesn't look like a Brownie server.` };
    case "not-allowed":
      return {
        kind: "block",
        text: `${host} doesn't allow this app. ${NOT_ALLOWED_HINT}`,
        action: { kind: "link", label: openIn(host) },
      };
    case "too-old":
      return {
        kind: "block",
        text: `${TOO_OLD_TITLE}. ${host} runs Brownie ${f.serverVersion}, older than this app supports.`,
        action: { kind: "link", label: OPEN_OWN_TAB },
      };
    case "needs-newer-app":
      return {
        kind: "block",
        text: "This server needs a newer app.",
        action: { kind: "reload", label: ADD.reloadToUpdate },
      };
    case "exists":
      return { kind: "note", text: `${host} is already in your workspaces.`, openIt: true };
    case "storage":
      return { kind: "note", text: STORAGE_FAILED };
  }
}

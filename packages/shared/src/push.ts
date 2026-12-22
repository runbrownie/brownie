import { z } from "zod";

/** True for a time zone the runtime's Intl knows (`Europe/Paris`); the push copy formats dates in it. */
export function isIanaZone(zone: string): boolean {
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

export const pushKeySchema = z.object({ publicKey: z.string() });

/** A browser's PushSubscription plus the label and time zone Settings shows. The endpoint must be https. */
export const pushSubscribeBodySchema = z.object({
  endpoint: z.url().refine((u) => u.startsWith("https://"), "Endpoint must be an https URL"),
  keys: z.object({ p256dh: z.string().min(1).max(200), auth: z.string().min(1).max(100) }),
  deviceName: z.string().min(1).max(80),
  timeZone: z.string().refine(isIanaZone, "Not a time zone"),
});
export type PushSubscribeBody = z.infer<typeof pushSubscribeBodySchema>;

export const pushDeviceSchema = z.object({
  id: z.string(),
  endpoint: z.string(),
  deviceName: z.string(),
  lastNotifiedAt: z.string().nullable(),
});
export type PushDevice = z.infer<typeof pushDeviceSchema>;

export const pushDevicesSchema = z.object({ devices: z.array(pushDeviceSchema) });

export const pushTestBodySchema = z.object({ endpoint: z.string().min(1) });
/** The service worker's own word that it handles a dismiss push, for its subscription. */
export const pushDismissableBodySchema = z.object({ endpoint: z.string().min(1) });
/**
 * The device's word that it no longer shows these notifications (`[tag, newestId]`, as a dismiss carries them): one
 * was tapped or swiped away, or the page closed it. The server then sends that device no dismiss for them.
 */
export const pushClosedBodySchema = z.object({
  endpoint: z.string().min(1),
  tags: z
    .array(z.tuple([z.string().min(1).max(512), z.string().max(128)]))
    .min(1)
    .max(200),
});

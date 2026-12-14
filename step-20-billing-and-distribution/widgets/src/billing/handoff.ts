import { z } from "zod";
export async function handoff(
  app: {
    getHostCapabilities: () => { openLinks?: unknown } | undefined;
    openLink: (p: { url: string }) => Promise<{ isError?: boolean }>;
  },
  result: unknown,
  origin?: string,
) {
  if (
    z
      .object({
        inputRequests: z.object({ checkout: z.object({ params: z.object({ mode: z.literal("url") }) }) }),
      })
      .safeParse(result).success
  )
    return "Continue with the secure prompt in your host. Refresh after payment.";
  const parsed = z.object({ structuredContent: z.object({ url: z.string().url() }) }).safeParse(result);
  if (!parsed.success) return "No verified link. Retry in chat.";
  const url = new URL(parsed.data.structuredContent.url);
  if (url.protocol !== "https:" || url.origin !== origin || url.username || url.password)
    return "Unexpected destination. Retry in chat.";
  if (!app.getHostCapabilities()?.openLinks) return "External links unavailable. Continue in chat.";
  try {
    const opened = await app.openLink({ url: url.href });
    return opened.isError
      ? "Link declined. Retry in chat."
      : "Refresh after completing the external step.";
  } catch {
    return "Could not open link. Retry in chat.";
  }
}

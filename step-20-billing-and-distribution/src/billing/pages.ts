const pages = {
  "/billing/success": [
    "Checkout returned",
    "Your subscription will update after verified payment processing. Return to Claude or ChatGPT and ask for get_my_plan. Refresh again if payment is pending.",
  ],
  "/billing/cancel": [
    "Checkout cancelled",
    "No upgrade was completed here. Return to Claude or ChatGPT and ask for get_my_plan to try again.",
  ],
  "/billing/options": [
    "Review monthly plans",
    "Pro costs $19 per month for 2,000 calls, 25 reports and 20 imports. Business costs $49 per month for 10,000 calls, 100 reports and 100 imports. Return to Claude or ChatGPT, check your company with get_my_plan and ask to run upgrade_plan with your choice. Only administrators can open external Checkout.",
  ],
};
export function billingPage(request: Request, privateMode: boolean) {
  const path = new URL(request.url).pathname;
  if (!privateMode || !Object.hasOwn(pages, path)) return;
  if (request.method !== "GET") return new Response(null, { status: 405 });
  const [title, message] = pages[path as keyof typeof pages];
  return new Response(
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>' +
      title +
      " | Stockroom</title><style>body{color-scheme:light dark;background:Canvas;color:CanvasText;font:1.2rem/1.6 system-ui;margin:10vh auto;padding:1rem;max-width:36em}</style><main><p>Stockroom · Test mode</p><h1>" +
      title +
      "</h1><p>" +
      message +
      "</p><p>Keep payment details out of chat. You can close this tab.</p></main></html>",
    {
      headers: {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "Content-Security-Policy":
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      },
    },
  );
}

// SignLoop's service worker. It shows the notifications SignLoop sends (lib/chat-turns/notices.ts) and
// opens the chat of one that is pressed, nothing else: no fetch handler and no cache. Its scope,
// /push/, holds no page, so it never controls one.

self.addEventListener("push", (event) => {
  let news = {};
  try {
    news = event.data?.json() ?? {};
  } catch {
    // A message this version cannot read is still announced: browsers require it.
  }
  const { body, tag, url } = news;
  event.waitUntil(
    self.registration.showNotification("SignLoop", {
      body: typeof body === "string" ? body : "There is news in one of your chats",
      icon: "/apple-icon.png",
      // One notification a chat: a newer one takes its place, and is announced again.
      ...(typeof tag === "string" && tag ? { tag, renotify: true } : {}),
      data: { url },
    }),
  );
});

self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const { origin } = self.location;
  const { url } = event.notification.data ?? {};
  const target = typeof url === "string" && URL.canParse(url, origin) ? new URL(url, origin) : null;
  event.waitUntil(
    self.clients.openWindow(target?.origin === origin ? target.href : `${origin}/dashboard`),
  );
});

# Turn alarm

A Cloudflare Worker that wakes SignLoop when a background reply may have lost its host. It is optional: without it, an open page or the hourly sweep finds the same reply, only later ([the runbook](../../docs/agent-loop-runbook.md) says how late).

Each reply has one SQLite Durable Object, which stores an opaque run id, a time and a count of failed calls. When the time comes it calls the app's dispatch route. The answer, `{"next": <milliseconds>}` or `{"next": null}`, is the next time to call, or that the object can delete itself. The app sets the first alarm with `PUT /runs/<id> {"at": <milliseconds>}`. Both directions carry the same bearer secret, which opens nothing else.

`bun run test`, `lint` and `check-types` run here and in CI. They need no Cloudflare account.

## Deploy

Workers Free is enough. Only the owner does this; no workflow deploys it.

1. Make a secret and keep it for steps 3 and 4: `openssl rand -hex 32`.
2. In this folder, sign in with `bunx wrangler login`, then deploy with the production domain:
   `bunx wrangler deploy --var APP_URL:https://<production domain>/api/internal/chat-run-dispatch`. Note the address it prints. Until step 3 the Worker answers 404 to everything.
3. `bunx wrangler secret put ALARM_SECRET`, and paste the secret.
4. In the web app's Vercel project, for Production only, set `CHAT_TASK_ALARM_URL` to the address of step 2 and `CHAT_TASK_ALARM_SECRET` to the secret, then redeploy. The app uses them only for accounts with `CHAT_TASK_TURN_HANDOFF=1`.
5. Check it. `curl -s -o /dev/null -w '%{http_code}' -X PUT <address>/runs/00000000-0000-4000-8000-000000000000` must print 404 without the secret. Then ask one question in a chat: about two minutes later `bunx wrangler tail` shows one alarm with no error.

To turn it off, remove `CHAT_TASK_ALARM_URL` and redeploy the app; alarms already set end by themselves. `bunx wrangler delete` removes the Worker and its objects.

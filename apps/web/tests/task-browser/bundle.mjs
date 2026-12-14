import * as Bun from "bun";

// A browser-only entry for the synthetic owner. Nothing here is reachable
// through a Next route or a deployed application build.
const result = await Bun.build({
  entrypoints: ["./tests/task-browser/composer.tsx"],
  target: "browser",
  minify: true,
  define: {
    "process.env.NODE_ENV": '"production"',
    "process.env": '{"NODE_ENV":"production"}',
  },
  plugins: [
    {
      name: "synthetic-viewer",
      setup(api) {
        api.onResolve(
          { filter: /^@workos-inc\/authkit-nextjs\/components$/ },
          () => ({
            path: "auth",
            namespace: "fixture",
          }),
        );
        api.onLoad({ filter: /.*/, namespace: "fixture" }, () => ({
          contents:
            'export const useAuth = () => ({ loading: false, user: { id: "synthetic-owner" } });',
          loader: "js",
        }));
      },
    },
  ],
});
const js = result.outputs.find((output) => output.path.endsWith(".js"));
if (!result.success || !js) throw new AggregateError(result.logs);
await Bun.write(Bun.stdout, js);

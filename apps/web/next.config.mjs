import { fileURLToPath } from "node:url";

/** @type {import('next').NextConfig} */
const nextConfig = {
  // The agent package is TypeScript source in packages/agent.
  transpilePackages: ["@twiggy/agent"],
  // Monorepo: tell Next where the workspace root is.
  turbopack: { root: fileURLToPath(new URL("../..", import.meta.url)) },
  outputFileTracingRoot: fileURLToPath(new URL("../..", import.meta.url)),
};

export default nextConfig;

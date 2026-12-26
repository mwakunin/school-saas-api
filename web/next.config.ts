import type { NextConfig } from "next";

/** Where the API runs in development. In production a proxy in front of both decides (README.md). */
const api = new URL(process.env.API_URL ?? "http://localhost:9999");

/**
 * The API reads the school from the address it is called at, and Next's proxy
 * calls it at the destination's address, so the destination names the school.
 */
const atSchool = `${api.protocol}//:school.localhost${api.port ? `:${api.port}` : ""}`;
const school = [{ type: "host" as const, value: "(?<school>[a-z0-9-]+)\\.localhost" }];

const nextConfig: NextConfig = {
  // The Dockerfile builds a server that runs without node_modules.
  output: process.env.NEXT_OUTPUT === "standalone" ? "standalone" : undefined,
  // This folder is the whole app. Next would otherwise see the API's lockfile
  // above it, take that folder for the project, and build to another path.
  outputFileTracingRoot: __dirname,
  turbopack: { root: __dirname },
  poweredByHeader: false,
  // No picture here goes through Next's image service, so it is not left open.
  images: { unoptimized: true },

  rewrites: async () => process.env.NODE_ENV === "development"
    ? [
        { source: "/api/auth/:path*", has: school, destination: `${atSchool}/api/auth/:path*` },
        { source: "/api/:path*", has: school, destination: `${atSchool}/:path*` },
      ]
    : [],

  headers: async () => [{
    source: "/:path*",
    headers: [
      { key: "Content-Security-Policy", value: "frame-ancestors 'none'; object-src 'none'; base-uri 'self'; form-action 'self'" },
      { key: "X-Content-Type-Options", value: "nosniff" },
      // The links we email carry a token in the address. It goes to no other site.
      { key: "Referrer-Policy", value: "same-origin" },
    ],
  }],
};

export default nextConfig;

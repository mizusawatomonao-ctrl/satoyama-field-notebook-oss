import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  reactStrictMode: true,
  outputFileTracingIncludes: {
    "/api/media/\\[id\\]/thumbnail": ["./node_modules/@ffmpeg/core/dist/umd/**"],
    "/api/test-delete": [
      "./node_modules/@ffmpeg/core/dist/umd/**",
      "./node_modules/@ffmpeg/core/package.json",
    ],
  },
};

export default nextConfig;

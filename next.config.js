/** @type {import('next').NextConfig} */
const nextConfig = {
  serverExternalPackages: ["@huggingface/transformers", "sharp", "@napi-rs/canvas"],
  devIndicators: false,
  agentRules: false,
  async rewrites() {
    return [
      { source: "/uploads/:path*", destination: "/api/static/uploads/:path*" },
      { source: "/outputs/:path*", destination: "/api/static/outputs/:path*" },
    ];
  },
};

module.exports = nextConfig;

# The ENGINE worker image — a standalone, horizontally-scalable render service.
# Built on the Playwright base so Chromium + all its system libs are already
# present (the scout and the overlay renderer drive headless Chromium). The
# HTTP API lives in the pepperly-app monorepo and has its own image.
FROM mcr.microsoft.com/playwright:v1.61.0-jammy

WORKDIR /app
ENV NODE_ENV=production
# Browsers ship in the base image — don't re-download during npm ci.
ENV PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1

# ffmpeg/ffprobe: the entire edit pipeline (transcode, trim, overlays,
# filmstrips) shells out to them. The Playwright base image does NOT ship the
# CLI — without this, imports die with `spawn ffmpeg ENOENT`.
RUN apt-get update \
  && apt-get install -y --no-install-recommends ffmpeg \
  && rm -rf /var/lib/apt/lists/*

COPY package*.json ./
COPY prisma ./prisma
# --ignore-scripts skips the postinstall (prisma generate + browser download);
# prisma generate runs explicitly below against the copied schema.
# --include=dev: NODE_ENV=production would otherwise omit devDependencies —
# but the pinned `prisma` CLI is a devDep, and without it npx would fetch the
# LATEST major (v7), which rejects our v6 schema.
# --legacy-peer-deps: the Claude Agent SDK declares a peer on @anthropic-ai/sdk
# >=0.93 while the project pins ^0.39; the lockfile was resolved leniently.
RUN npm ci --ignore-scripts --legacy-peer-deps --include=dev && npx prisma generate

COPY . .

# Scale throughput by running more replicas of this one process.
CMD ["npm", "run", "worker"]

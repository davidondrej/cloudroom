# sandbox-host: stands in for the Cloudroom website's sandbox API for one user. Build after `pnpm build`.
# Run with -v /var/run/docker.sock:/var/run/docker.sock -v /var/lib/sandbox-host:/data -e DATA_DIR=/data --network host
FROM node:24-slim
WORKDIR /app
COPY dist/main.js /app/main.js
ENV NODE_ENV=production
CMD ["node", "/app/main.js"]

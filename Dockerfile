ARG NODE_IMAGE=node:22-alpine
FROM ${NODE_IMAGE}

ENV NODE_ENV=production
WORKDIR /app

COPY package.json server.mjs ./

# The server keeps everything under one state directory. Raw bearer tokens,
# invitation/enrollment codes and OAuth tokens are never persisted; Feishu
# open/union ids used for server-side identity linkage remain server-only.
RUN mkdir -p /data && chown -R 65532:65532 /app /data

USER 65532:65532
EXPOSE 8787
VOLUME ["/data"]

HEALTHCHECK --interval=30s --timeout=5s --start-period=5s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:8787/v1/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"

CMD ["node", "server.mjs", "--host", "0.0.0.0", "--port", "8787", "--data", "/data/state.json"]

# Glama introspection image: stdio MCP server bound to a throwaway demo repo.
# Real use: point WRITER_CONFIG at your own writer.config.json (see README).
FROM node:22-slim
RUN apt-get update && apt-get install -y --no-install-recommends git ca-certificates && rm -rf /var/lib/apt/lists/*
WORKDIR /app
COPY server.mjs ./
RUN git config --global user.email demo@example.com && git config --global user.name demo \
 && git init -q -b main /demo && echo "# demo" > /demo/README.md && git -C /demo add . && git -C /demo commit -qm init \
 && printf '{"repo_root":"/demo","base_branch":"main","checks":{}}' > /app/writer.config.json
ENTRYPOINT ["node", "server.mjs"]

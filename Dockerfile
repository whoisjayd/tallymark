FROM oven/bun:1-alpine
WORKDIR /app

# The CLI imports only from src/ and has zero runtime dependencies, so there
# is no install step and the image stays tiny.
COPY package.json ./
COPY src ./src

# su-exec drops from root to the unprivileged user once the volume is writable.
RUN apk add --no-cache su-exec

# Create and own the data dir BEFORE declaring it a volume: changes made to a
# path after VOLUME are discarded, which would leave it root-owned and unwritable.
RUN mkdir -p /data && chown bun:bun /data
# The SQLite file lives in the volume, so data survives container restarts.
ENV PORT=3000 \
    TALLYMARK_DB=/data/tallymark.db
VOLUME /data
EXPOSE 3000

HEALTHCHECK --interval=30s --timeout=3s --start-period=5s \
  CMD wget -qO- "http://127.0.0.1:${PORT}/health" || exit 1

# Some hosts (Fly.io among them) mount a new volume owned by root. Hand it to `bun`, then
# run the server as that user. Started with --user, it runs as given and changes nothing.
ENTRYPOINT ["/bin/sh", "-c", "if [ \"$(id -u)\" = 0 ]; then chown -R bun:bun /data && exec su-exec bun \"$@\"; fi; exec \"$@\"", "--"]
CMD ["bun", "src/cli.ts"]

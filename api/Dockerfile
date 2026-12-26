# CloudStrucc Diagram Generator API - Dockerfile
# node:22 — better-sqlite3 v13 declares engines.node >= 22. On node:20 its N-API
# prebuild loads but segfaults (exit 139) the moment a Database is opened.
FROM node:22-bookworm-slim

# Install system dependencies
RUN apt-get update && apt-get install -y \
    python3.11 \
    python3-pip \
    graphviz \
    && rm -rf /var/lib/apt/lists/*

# Install Python packages from requirements.txt — the ONE list.
# This used to be a second, hand-copied list right here, which drifted from
# requirements.txt in both directions; `pypdf` was added to that file and never
# reached the image, so PDF upload failed in production with "pypdf is not
# installed". Copied before the app code so the layer caches on its own.
COPY requirements.txt ./
RUN pip3 install --no-cache-dir --break-system-packages -r requirements.txt \
    && python3 -c "import pypdf, diagrams, openai, azure.identity; print('python deps ok')" 

# Set working directory
WORKDIR /app

# Copy package files
COPY package*.json ./

# Install Node.js dependencies.
# better-sqlite3 is a native module. It normally installs a prebuilt binary, but
# build-essential is added as a fallback so the build cannot fail if no prebuild
# matches, then purged in the same layer to keep the image small. (python3 is NOT
# purged — the diagram renderer needs it at runtime.)
# better-sqlite3 ships N-API prebuilds for linux-x64, so no build toolchain is
# needed. The self-test below opens a real database at build time, so an ABI or
# engines mismatch fails the BUILD loudly instead of segfaulting the container.
RUN npm ci --omit=dev \
    && rm -rf /root/.npm \
    && node -e "const D=require('better-sqlite3');const d=new D('/tmp/selftest.db');d.exec('CREATE TABLE t(a)');d.prepare('INSERT INTO t VALUES (?)').run(1);if(d.prepare('SELECT a FROM t').get().a!==1)process.exit(1);d.close();console.log('✓ better-sqlite3 self-test passed on node '+process.version)" 

# Copy application code
COPY . .

RUN chmod +x scripts/generate_diagram.py 2>/dev/null || true

# Create diagrams + a local SQLite directory for development.
# IN PRODUCTION THE DATABASE IS NOT HERE: this filesystem is wiped on every
# restart, redeploy and scale event, so App Service sets SQLITE_PATH to
# /home/data/..., on the app's persistent share, which overrides the ENV below.
# That default is for `docker run` with no settings. See DEPLOYMENT-SQLITE.md.
RUN mkdir -p diagrams data
ENV SQLITE_PATH=/app/data/diagram-generator.db

# Expose port
EXPOSE 3000

# Health check
HEALTHCHECK --interval=30s --timeout=10s --start-period=40s --retries=3 \
    CMD node -e "require('http').get('http://localhost:3000/health', (res) => { process.exit(res.statusCode === 200 ? 0 : 1); });"

# Start application
CMD ["node", "server.js"]

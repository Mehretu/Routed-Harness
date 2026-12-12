# Isolated dev & test container for Copperline's routed Pi 1.8.0 harness (TRP2 Week 1).
# Keeps host files and credentials off-limits while matching the pinned @earendil-works/pi-coding-agent runtime.
FROM node:22-bookworm

ENV PI_VERSION=1.8.0 \
    PI_CODING_AGENT_DIR=/home/node/.pi/agent \
    DEBIAN_FRONTEND=noninteractive

# Pin exact Pi 1.8.0 without running postinstall scripts (matches Harbor 0.28.0 install discipline).
# node:22-bookworm already ships with git, curl, python3, and ca-certificates.
RUN npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force \
    && pi --version

RUN mkdir -p /home/node/.pi/agent /workspace \
    && chown -R node:node /home/node/.pi /workspace

USER node
WORKDIR /workspace

CMD ["bash"]

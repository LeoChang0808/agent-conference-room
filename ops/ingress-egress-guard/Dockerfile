# Isolated synthetic guard only, ARM64. No automatic package download in this image build.
# The apt-probe image is created independently using signed Debian repositories;
# every package byte is checked against the seven-file lock before offline install.
ARG PACKAGE_IMAGE=ai-office/egress-guard-apt-probe:4953a96
FROM ${PACKAGE_IMAGE} AS packages
FROM node:22.24.0-trixie-slim@sha256:45721e27b64d8e502e2f73c1662ecc4ec1e21da6c750402cbff7b508b4e42298
WORKDIR /guard
COPY ops/ingress-egress-guard/nftables.arm64.sha256 /guard/nftables.arm64.sha256
RUN --mount=type=bind,from=packages,source=/tmp/nft-debs,target=/tmp/nft-debs,ro \
    test "$(dpkg --print-architecture)" = arm64 \
 && cd /tmp/nft-debs \
 && test "$(find . -maxdepth 1 -type f -name '*.deb' | wc -l)" = 7 \
 && sha256sum -c /guard/nftables.arm64.sha256 \
 && dpkg -i ./*.deb \
 && nft --version
COPY ops/connector-edge/egress-policy.proposal.nft /guard/policy.nft
COPY ops/connector-edge/egress-policy.local-dns.proposal.nft /guard/policy.local-dns.nft
COPY ops/ingress-egress-guard/guard.mjs /guard/guard.mjs
COPY ops/ingress-egress-supervisor/policy-digest.mjs /guard/policy-digest.mjs
COPY ops/connector-egress-policy/policy.mjs /connector-egress-policy/policy.mjs
COPY ops/connector-egress-policy/render.mjs /connector-egress-policy/render.mjs
COPY ops/connector-egress-policy/reviewed-synthetic-fixture.mjs /connector-egress-policy/reviewed-synthetic-fixture.mjs
ENV AI_OFFICE_EGRESS_GUARD_SYNTHETIC=false AI_OFFICE_EGRESS_GUARD_ONE_SHOT_SYNTHETIC=false AI_OFFICE_EGRESS_GUARD_LOCAL_DNS_SYNTHETIC=false AI_OFFICE_EGRESS_GUARD_RENDERED_FIXTURE_SYNTHETIC=false
# Only an explicitly approved disposable internal-only namespace may run as root+NET_ADMIN.
# Default user and entrypoint refuse an unenabled guard; no host ports or privileges declared.
USER 65532:65532
ENTRYPOINT ["node", "/guard/guard.mjs"]

# The kman image of the Node build (SPEC §15, ADR 0024). GoReleaser's dockers_v2
# builds it from the released linux binaries: the build context holds
# linux/<arch>/kman and the files .goreleaser.node.yaml names, so this file does
# not work with a plain `docker build .`.
#
# Node links glibc, libstdc++, libgcc_s and libatomic (it carries its own
# OpenSSL, zlib and zstd). base-nossl gives glibc, CA certificates and tzdata
# without unused OpenSSL; the three C/C++ runtime libraries come from the same
# project's image for Node 26. Both are pinned by digest; Dependabot proposes
# digest updates.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661 AS node
FROM gcr.io/distroless/base-nossl-debian13:nonroot@sha256:a6d287ece9070d33e24682f426e24c95f3ee30ca5a5ffc0826d6be87aba0441b
ARG TARGETPLATFORM
COPY --from=node /usr/lib/*-linux-gnu/libstdc++.so.6* /usr/lib/*-linux-gnu/libgcc_s.so.1 /usr/lib/*-linux-gnu/libatomic.so.1* /usr/lib/
COPY --from=node /var/lib/dpkg/status.d/libstdc++6 /var/lib/dpkg/status.d/libgcc-s1 /var/lib/dpkg/status.d/libatomic1 /var/lib/dpkg/status.d/
COPY server/release/$TARGETPLATFORM/ /usr/share/doc/kman/
COPY $TARGETPLATFORM/kman /usr/bin/kman
USER 65532:65532
# The image has no curl: kman asks its own proxy listener's /kman/readyz, at the
# address kman.yaml names (docs/operator-guide/availability.md). A container
# running some other command, such as keygen, ends before the first check.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["/usr/bin/kman", "healthcheck"]
ENTRYPOINT ["/usr/bin/kman"]

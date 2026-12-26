# The kman image of the Node build (SPEC §15, ADR 0024). GoReleaser's dockers_v2
# builds it from the released linux binaries: the build context holds
# linux/<arch>/kman and the files .goreleaser.node.yaml names, so this file does
# not work with a plain `docker build .`.
#
# Node needs glibc, libstdc++, libgcc_s and libatomic. The base has all but the
# last, which comes from the same project's image for Node 26. Both are pinned by
# digest; Dependabot proposes digest updates.
FROM gcr.io/distroless/nodejs26-debian13:nonroot@sha256:1999add58ac3e8267655ac284abb7a518edd4bc39c2d41fa77beb50844421661 AS node
FROM gcr.io/distroless/cc-debian13:nonroot@sha256:147226966a55b5d45e282d5c504872f2b0abcc2ef2a3a7eba44f8e175f872bdd
ARG TARGETPLATFORM
COPY --from=node /usr/lib/*-linux-gnu/libatomic.so.1* /usr/lib/
COPY --from=node /var/lib/dpkg/status.d/libatomic1 /var/lib/dpkg/status.d/libatomic1
COPY server/release/$TARGETPLATFORM/ /usr/share/doc/kman/
COPY $TARGETPLATFORM/kman /usr/bin/kman
USER 65532:65532
# The image has no curl: kman asks its own proxy listener's /kman/readyz, at the
# address kman.yaml names (docs/operator-guide/availability.md). A container
# running some other command, such as keygen, ends before the first check.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["/usr/bin/kman", "healthcheck"]
ENTRYPOINT ["/usr/bin/kman"]

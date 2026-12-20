# The kman image (SPEC §15). GoReleaser's dockers_v2 builds it from the
# released linux binaries: the build context holds linux/<arch>/kman, so this
# file does not work with a plain `docker build .`.
#
# The base is pinned by digest; Dependabot proposes digest updates.
FROM gcr.io/distroless/static-debian12:nonroot@sha256:afa5c872c891853ca7fcf1f12c3edb23f7eeef36189728842dd51042ff57f7ab
ARG TARGETPLATFORM
COPY $TARGETPLATFORM/kman /usr/bin/kman
USER 65532:65532
# The image has no curl: kman asks its own proxy listener's /kman/readyz, at the
# address kman.yaml names (docs/operator-guide/availability.md). A container
# running some other command, such as keygen, ends before the first check.
HEALTHCHECK --interval=30s --timeout=10s --start-period=30s --retries=3 CMD ["/usr/bin/kman", "healthcheck"]
ENTRYPOINT ["/usr/bin/kman"]

# ============================================================================
# live-pg.sh - the PostgreSQL the site uses, for the tests. Sourced, not run.
#
# LIVE_PG_MAJOR is the one place that names the live major. When the site's
# cluster moves to a new major, change it here: test/tooling/live-postgres.test.ts
# then fails until LIVE_PG_IMAGE below and Dockerfile.migrate have followed.
#
# LIVE_PG_IMAGE is the image the site's cluster runs (CloudNativePG's own,
# Debian with glibc), pinned by digest, so the tests sort, compare and search
# text exactly as the site does.
# ============================================================================
LIVE_PG_MAJOR=18
LIVE_PG_IMAGE=ghcr.io/cloudnative-pg/postgresql:18.7-202612210809-minimal-trixie@sha256:ab3f69f6704b134a409636e74c0f7f6c6550826511687d9ae720ff0488612da0

# live_pg_run <superuser password> [docker run option...]
#   Starts a throwaway server and prints its container id. The image carries no
#   entrypoint (in the cluster the operator makes the database), so this makes
#   one, with the cluster's encoding, locale and time zone (C.UTF-8, UTC).
#   Loopback inside the container is trusted; everyone else needs the password.
#   The container runs as root and the server as postgres, so `docker exec` can
#   read a /repo that was checked out under umask 077. PATH puts the server's
#   own psql before Debian's wrapper of the same name.
#   Logging: csvlog, as CNPG fixes it for the cluster (beside stderr).
live_pg_run() {
  _pw=$1; shift
  docker run -d --user 0:0 -e POSTGRES_PASSWORD="$_pw" \
    -e PATH="/usr/lib/postgresql/$LIVE_PG_MAJOR/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin" \
    "$@" "$LIVE_PG_IMAGE" sh -euc '
      as_postgres="setpriv --reuid=postgres --regid=postgres --init-groups"
      data=/var/lib/postgresql/data
      (umask 077; printf "%s\n" "$POSTGRES_PASSWORD" >/tmp/pw)
      chown postgres /tmp/pw
      unset POSTGRES_PASSWORD
      $as_postgres initdb -D "$data" -U postgres --pwfile=/tmp/pw --auth=trust \
        --encoding=UTF8 --lc-collate=C.UTF-8 --lc-ctype=C.UTF-8 --data-checksums
      rm /tmp/pw
      echo "host all all all scram-sha-256" >>"$data/pg_hba.conf"
      exec $as_postgres postgres -D "$data" -c "listen_addresses=*" -c timezone=UTC -c log_timezone=UTC \
        -c logging_collector=on -c log_destination=stderr,csvlog'
}

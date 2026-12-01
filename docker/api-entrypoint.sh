#!/bin/sh
set -eu
mkdir -p /app/data /var/tmp/ledgerly-invoices
chown -R ledgerly:ledgerly /app/data /var/tmp/ledgerly-invoices
exec gosu ledgerly node backend/server.mjs

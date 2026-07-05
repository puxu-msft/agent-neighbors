#!/usr/bin/env bash
set -eou pipefail


# claude plugin marketplace add --scope project ./
# claude plugin install --scope project intercom@xps-marketplace

claude plugin marketplace update xps-marketplace
claude plugin update --scope project intercom@xps-marketplace

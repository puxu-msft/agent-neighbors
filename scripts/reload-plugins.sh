#!/usr/bin/env bash
set -eou pipefail

claude plugin marketplace update intercom-marketplace
claude plugin update --scope project intercom@intercom-marketplace

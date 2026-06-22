#!/usr/bin/env bash
set -eou pipefail

# claude plugin marketplace remove neighbors-marketplace
# claude plugin remove --scope project neighbors@neighbors-marketplace

# claude plugin marketplace add --scope project ./
# claude plugin install --scope project intercom@intercom-marketplace

claude plugin marketplace update intercom-marketplace
claude plugin update --scope project intercom@intercom-marketplace

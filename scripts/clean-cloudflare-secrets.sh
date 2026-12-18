# Sourced by the nightly refresh steps: a pasted newline or quote makes Cloudflare refuse the account.
# Never print a secret value here.
for name in CLOUDFLARE_ACCOUNT_ID CLOUDFLARE_API_TOKEN; do
  value=${!name-}
  value=${value//[[:space:]]/}
  while [[ $value == [\"\']* ]]; do value=${value:1}; done
  while [[ $value == *[\"\'] ]]; do value=${value%?}; done
  if [[ -z $value ]]; then
    echo "Missing $name secret" >&2
    exit 1
  fi
  if [[ $value != "${!name}" ]]; then
    echo "$name had whitespace or surrounding quotes; trimmed" >&2
    export "$name=$value"
  fi
done
unset name value
if [[ ! $CLOUDFLARE_ACCOUNT_ID =~ ^[0-9a-f]{32}$ ]]; then
  echo "CLOUDFLARE_ACCOUNT_ID is not a 32-character hex account ID (length ${#CLOUDFLARE_ACCOUNT_ID} after trimming)" >&2
  exit 1
fi

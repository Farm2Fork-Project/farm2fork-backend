# A throwaway Fabric network for QA. It is a copy of farm2fork-blockchain with
# its own names, so the developer's network and ledger are never touched.
# Sourced by stack.sh (bash).
FABRIC_SRC="$ROOT/farm2fork-blockchain"
FABRIC_QA="$RUN/fabric"
FABRIC_PROJECT=f2ftestfabric
FABRIC_PEER_ID=f2ftest-peer0

fabric_down() {
  [ -f "$FABRIC_QA/network/compose/compose-net.yaml" ] || return 0
  COMPOSE_PROJECT_NAME=$FABRIC_PROJECT docker compose -p "$FABRIC_PROJECT" \
    -f "$FABRIC_QA/network/compose/compose-net.yaml" down -v >>"$RUN/logs/fabric.log" 2>&1
  # Chaincode containers and images that this peer built.
  docker ps -aq --filter "name=dev-$FABRIC_PEER_ID-" | xargs -r docker rm -f >/dev/null 2>&1
  docker images -q "dev-$FABRIC_PEER_ID-*" | xargs -r docker rmi -f >/dev/null 2>&1
  rm -rf "$FABRIC_QA"
}

fabric_up() {
  local p
  for p in 7050 7051 9443; do
    port_free $p || { echo "✖ Port $p is in use (stop your own Fabric network first)." >&2; return 1; }
  done
  for p in fabric-peer:3.1.4 fabric-orderer:3.1.4; do
    docker image inspect "ghcr.io/hyperledger/$p" >/dev/null || return 1
  done
  docker image inspect hyperledger/fabric-ccenv:3.1 >/dev/null || return 1
  echo "• Fabric (isolated copy)"
  rm -rf "$FABRIC_QA" && mkdir -p "$FABRIC_QA/network" "$FABRIC_QA/chaincode"
  cp -R "$FABRIC_SRC/config" "$FABRIC_SRC/scripts" "$FABRIC_QA/"
  cp -R "$FABRIC_SRC/network/config" "$FABRIC_SRC/network/scripts" "$FABRIC_SRC/network/compose" "$FABRIC_QA/network/"
  cp -R "$FABRIC_SRC/chaincode/farm2fork-chaincode" "$FABRIC_QA/chaincode/"
  ln -s "$FABRIC_SRC/bin" "$FABRIC_QA/bin"
  local compose="$FABRIC_QA/network/compose/compose-net.yaml"
  sed -i '' \
    -e 's/container_name: orderer\.farm2fork\.com/container_name: f2ftest-orderer/' \
    -e "s/container_name: peer0\.farm2fork\.com/container_name: $FABRIC_PEER_ID/" \
    -e "s/CORE_PEER_ID=peer0\.farm2fork\.com/CORE_PEER_ID=$FABRIC_PEER_ID/" \
    -e 's/NETWORKMODE=farm2fork-fabric/NETWORKMODE=f2ftest-fabric/' \
    -e 's/name: farm2fork-fabric$/name: f2ftest-fabric/' \
    -e 's/"7050:/"127.0.0.1:7050:/' -e 's/"7051:/"127.0.0.1:7051:/' -e 's/"9443:/"127.0.0.1:9443:/' "$compose"
  # Refuse to continue if any developer name survived the rewrite.
  if grep -qE 'container_name: (orderer|peer0)\.|farm2fork-fabric' "$compose"; then
    echo "✖ Fabric compose rewrite failed." >&2; return 1
  fi
  cat >"$FABRIC_QA/.env" <<ENV
COMPOSE_PROJECT_NAME=$FABRIC_PROJECT
ORDERER_CONTAINER_NAME=f2ftest-orderer
PEER_CONTAINER_NAME=$FABRIC_PEER_ID
ENV
  # Vendored, so the peer can build the chaincode without the internet.
  (cd "$FABRIC_QA/chaincode/farm2fork-chaincode" && GOPROXY=off go mod vendor) >"$RUN/logs/fabric.log" 2>&1 \
    && "${CLEAN[@]}" GOPROXY=off bash "$FABRIC_QA/scripts/deploy-chaincode.sh" >>"$RUN/logs/fabric.log" 2>&1 \
    || { tail -30 "$RUN/logs/fabric.log" >&2; return 1; }
}

# Settings the API and worker need to reach the QA peer, written as a file
# because the services start with a clean environment.
fabric_env() {
  local org="$FABRIC_QA/network/organizations/peerOrganizations/farm2fork.com"
  local msp="$org/users/Admin@farm2fork.com/msp"
  cat <<ENV
export FABRIC_READ_ENABLED=true
export FABRIC_PEER_ENDPOINT=localhost:7051
export FABRIC_PEER_HOST_ALIAS=peer0.farm2fork.com
export FABRIC_TLS_ROOT_CERT_PATH='$org/peers/peer0.farm2fork.com/tls/ca.crt'
export FABRIC_IDENTITY_CERT_PATH='$(ls "$msp"/signcerts/*.pem | head -1)'
export FABRIC_IDENTITY_KEY_PATH='$(ls "$msp"/keystore/* | head -1)'
export BLOCKCHAIN_POLL_INTERVAL_MS=1000
ENV
}

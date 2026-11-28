package core

import (
	"bytes"
	"context"
	"encoding/json"
	"slices"
	"testing"
	"time"

	"maunium.net/go/mautrix/crypto"
)

func TestCryptoSnapshotCanonicalizesLegacyArrays(t *testing.T) {
	ctx := context.Background()
	kv := memoryByteStore{values: map[string][]byte{}}
	key := []byte("test pickle key")
	store, err := newPersistentCryptoStore(ctx, kv, "crypto", key)
	if err != nil {
		t.Fatal(err)
	}
	group, err := crypto.NewOutboundGroupSession("!room:test", nil)
	if err != nil {
		t.Fatal(err)
	}
	group.Users[crypto.UserDevice{UserID: "@alice:test", DeviceID: "B"}] = crypto.OGSAlreadyShared
	group.Users[crypto.UserDevice{UserID: "@alice:test", DeviceID: "A"}] = crypto.OGSIgnored
	group.Users[crypto.UserDevice{UserID: "@bob:test", DeviceID: "A"}] = crypto.OGSAlreadyShared
	store.OutGroupSessions[group.RoomID] = group
	store.OutdatedUsers["@bob:test"] = struct{}{}
	store.OutdatedUsers["@alice:test"] = struct{}{}
	store.messageIndices[storedMessageIndexKey{SenderKey: "sender", SessionID: "session", Index: 10}] = storedMessageIndexValue{EventID: "$later", Timestamp: 2}
	store.messageIndices[storedMessageIndexKey{SenderKey: "sender", SessionID: "session", Index: 2}] = storedMessageIndexValue{EventID: "$earlier", Timestamp: 1}
	store.olmHashes[[32]byte{2}] = time.Unix(2, 0)
	store.olmHashes[[32]byte{1}] = time.Unix(1, 0)

	if err := store.save(ctx); err != nil {
		t.Fatal(err)
	}
	canonical := bytes.Clone(kv.values["crypto"])
	var legacy persistedCryptoSnapshot
	if err := json.Unmarshal(canonical, &legacy); err != nil {
		t.Fatal(err)
	}
	slices.Reverse(legacy.OutGroupSessions[group.RoomID].Users)
	slices.Reverse(legacy.OutdatedUsers)
	slices.Reverse(legacy.MessageIndices)
	slices.Reverse(legacy.OlmHashes)
	kv.values["crypto"], err = json.Marshal(legacy)
	if err != nil {
		t.Fatal(err)
	}
	store, err = newPersistentCryptoStore(ctx, kv, "crypto", key)
	if err != nil {
		t.Fatal(err)
	}
	for i := 0; i < 20; i++ {
		if err := store.save(ctx); err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(canonical, kv.values["crypto"]) {
			t.Fatalf("unchanged crypto snapshot differed on save %d", i)
		}
	}

	hash, receivedAt := [32]byte{3}, time.Unix(3, 0)
	if err := store.PutOlmHash(ctx, hash, receivedAt); err != nil {
		t.Fatal(err)
	}
	reopened, err := newPersistentCryptoStore(ctx, kv, "crypto", key)
	if err != nil {
		t.Fatal(err)
	}
	got, err := reopened.GetOlmHash(ctx, hash)
	if err != nil || !got.Equal(receivedAt) {
		t.Fatalf("new Olm hash was not persisted: got %v, err %v", got, err)
	}
}

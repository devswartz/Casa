import CryptoKit
import Foundation
import Security

/*
 * WHICH WIFI NETWORKS BELONG TO WHICH OF CASA'S PLACES — LEARNED ON THE
 * PHONE, AND NEVER SENT ANYWHERE.
 *
 * WHY THE PHONE LEARNS THIS INSTEAD OF BEING TOLD. The alternative was a
 * configured home SSID on the server. That needs a config-file edit, puts the
 * household's network name in reach of a PUBLIC repository, only ever covers
 * home, and breaks silently the day Devon changes his router. Learning it here
 * needs no configuration at all, generalises to every saved place, self-heals
 * when a router or a network name changes, and means casa's server never
 * learns what the household's networks are called.
 *
 * WHAT IS STORED, AND WHAT IS NOT. Never the network name. The phone keeps
 * `SHA256(salt ‖ ssid)`, truncated, under the place's id; the salt is 32 random
 * bytes generated once and kept in the Keychain beside the collector
 * credential, with the same `kSecAttrAccessibleAfterFirstUnlock` accessibility
 * for the same reason — a geofence wake happens with the phone locked in a
 * pocket, and a salt that cannot be read then would silently stop all matching.
 *
 * HOW MUCH THAT IS WORTH, SAID HONESTLY. SSIDs are low-entropy: anybody
 * holding BOTH the salt and the hash can confirm a guess. This is not
 * protection against the owner of the device, and it is not pretending to be.
 * What it buys is that the artefact sitting in `UserDefaults` — the thing that
 * ends up in a device backup, a container dump, or a diagnostic copied out of
 * the app — is not a readable list of the household's network names. The
 * stronger protection is that the name never goes on the wire at all, which is
 * an architectural fact rather than a cryptographic one.
 *
 * NOTHING HERE DECIDES ANYTHING. See `CollectorNetworkState.atPlace` and the
 * long comment on `CollectorCadence.shouldStartBurst`: a learned network is
 * reported as a boolean and is deliberately NOT an input to any burst
 * decision, because a car's hotspot parked in the driveway is learned as a
 * "home" network and no hash can tell the two apart.
 */
enum CollectorPlaceNetworks {
    /// Several networks per place is normal — a 2.4 GHz and a 5 GHz name, a
    /// guest network, a mesh node with its own name. Capped so that a phone
    /// cycling through networks cannot grow this without bound.
    static let maxPerPlace = 4

    private static let service = "com.devswartz.casa.collector"
    private static let saltAccount = "wifisalt"
    private static let saltBytes = 32

    /// `SHA256(salt ‖ utf8(ssid))`, first 128 bits, hex.
    ///
    /// Nil when no salt can be obtained — a locked Keychain before first
    /// unlock, or a Keychain that refused to store one. Nil is "cannot say",
    /// and every caller treats it that way; it must never collapse to a
    /// constant, because a constant would make every network match every
    /// place.
    static func fingerprint(of ssid: String) -> String? {
        /* `seed`, not `salt`: naming the binding after the function it calls
           is legal and reads as a bug. */
        guard !ssid.isEmpty, let seed = salt(), let name = ssid.data(using: .utf8) else { return nil }
        var input = Data(seed)
        input.append(name)
        let digest = SHA256.hash(data: input)
        return digest.prefix(16).map { String(format: "%02x", $0) }.joined()
    }

    /// Is this network one we have seen inside a saved place?
    static func isLearned(_ fingerprint: String) -> Bool {
        placeId(for: fingerprint) != nil
    }

    /// Which place, if any. Used for logging and for the prune; the burst
    /// decision does not read it.
    static func placeId(for fingerprint: String) -> String? {
        for (place, prints) in CollectorDefaults.placeNetworks where prints.contains(fingerprint) {
            return place
        }
        return nil
    }

    /// Records this network as belonging to that place. Newest first, so a
    /// router swap pushes the dead network out of the cap on its own.
    ///
    /// A fingerprint learned at one place and then seen at another MOVES: the
    /// most recent observation wins. That is the self-healing case — a phone
    /// taken to a new house whose owner kept the previous occupant's network
    /// name — and it is cheap because nothing downstream depends on which
    /// place a network maps to.
    static func learn(_ fingerprint: String, at placeId: String) {
        var all = CollectorDefaults.placeNetworks
        for (place, prints) in all where place != placeId && prints.contains(fingerprint) {
            all[place] = prints.filter { $0 != fingerprint }
            if all[place]?.isEmpty == true { all[place] = nil }
        }
        var prints = all[placeId] ?? []
        prints.removeAll { $0 == fingerprint }
        prints.insert(fingerprint, at: 0)
        all[placeId] = Array(prints.prefix(maxPerPlace))
        CollectorDefaults.placeNetworks = all
    }

    /// Drops everything learned for places casa no longer has. Called when the
    /// web layer hands a new place list down, so a deleted place does not
    /// leave its networks behind.
    static func prune(toPlaces ids: Set<String>) {
        let all = CollectorDefaults.placeNetworks
        let kept = all.filter { ids.contains($0.key) }
        guard kept.count != all.count else { return }
        CollectorDefaults.placeNetworks = kept
    }

    /// The off switch. `apply(enabled: false)` is destructive on purpose, and
    /// that has to include this: a collector that has been switched off must
    /// not keep a record of the household's networks, salted or not.
    static func forget() {
        CollectorDefaults.placeNetworks = [:]
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: saltAccount,
        ]
        SecItemDelete(query as CFDictionary)
    }

    // MARK: - the salt

    /// Generated on first use, inside the Keychain, never derived from
    /// anything guessable and never sent anywhere.
    ///
    /// DELIBERATELY NOT CACHED IN A STATIC VAR. It is read from the Keychain
    /// every time, which costs microseconds and happens at most once every ten
    /// seconds (`identifyFloor` in CollectorNetworkObserver) plus once per
    /// learning attempt. The alternative — mutable global state — is the first
    /// of its kind in this codebase, is an error under Swift 6, and brings a
    /// cache-invalidation hazard with it: `forget()` deletes the Keychain item,
    /// and a cache that outlived it would keep hashing with a secret that no
    /// longer exists. Not worth a Keychain read.
    private static func salt() -> [UInt8]? {
        if let existing = loadSalt() { return existing }
        var bytes = [UInt8](repeating: 0, count: saltBytes)
        guard SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes) == errSecSuccess else {
            NSLog("casa collector: no randomness for the wifi salt; place networks stay unlearned")
            return nil
        }
        /* And then read back what is actually persisted, rather than
           returning the bytes we hoped to persist: on `errSecDuplicateItem`
           another process (or an earlier race in this one) has already stored
           a DIFFERENT salt, and every hash in the store was computed with that
           one. A fingerprint computed from the wrong salt matches nothing and
           would read as "a network I have never seen here". */
        _ = storeSalt(bytes)
        return loadSalt()
    }

    private static func loadSalt() -> [UInt8]? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: saltAccount,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var item: CFTypeRef?
        guard SecItemCopyMatching(query as CFDictionary, &item) == errSecSuccess,
              let data = item as? Data, data.count == saltBytes
        else { return nil }
        return [UInt8](data)
    }

    private static func storeSalt(_ bytes: [UInt8]) -> Bool {
        let item: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: saltAccount,
            kSecValueData as String: Data(bytes),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlock,
        ]
        let status = SecItemAdd(item as CFDictionary, nil)
        if status == errSecDuplicateItem { return loadSalt() != nil }
        if status != errSecSuccess {
            NSLog("%@", "casa collector: could not store the wifi salt (OSStatus \(Int(status)))")
            return false
        }
        return true
    }
}

//! Pairing "Wireless debugging" Android 11+ (`adb pair ip:port kode`) dan TLS untuk port connect.
//!
//! Disalin dari perilaku AOSP `packages/modules/adb` (pairing_auth, pairing_connection,
//! client/adb_wifi.cpp) dan BoringSSL `crypto/curve25519/spake25519.cc`:
//! 1. TLS 1.3 ke port pairing, kedua pihak memakai sertifikat self-signed (sertifikat lawan tidak
//!    diperiksa, sama seperti AOSP). Dari sesi TLS diekspor 64 byte (label `adb-label\0`).
//! 2. Password SPAKE2 = kode 6 digit (ASCII) ++ 64 byte ekspor TLS. SPAKE2 versi BoringSSL
//!    (Ed25519, titik M/N BoringSSL, nama "adb pair client\0"/"adb pair server\0").
//! 3. Kunci AES-128-GCM = HKDF-SHA256(kunci SPAKE2, salt kosong, "adb pairing_auth aes-128-gcm key").
//! 4. Tukar PeerInfo 8192 byte terenkripsi: kita kirim kunci publik adb, perangkat membalas GUID.
//!
//! Paket pairing: versi (1 byte, =1), tipe (1 byte: 0 SPAKE2_MSG, 1 PEER_INFO), panjang (u32
//! big-endian, 1..=16384), lalu isi.

use base64::Engine;
use curve25519_dalek::constants::ED25519_BASEPOINT_POINT;
use curve25519_dalek::edwards::{CompressedEdwardsY, EdwardsPoint};
use curve25519_dalek::scalar::Scalar;
use hmac::{Hmac, Mac};
use rsa::traits::PublicKeyParts;
use rsa::{Pkcs1v15Sign, RsaPrivateKey};
use sha2::{Digest, Sha256, Sha512};
use std::sync::Arc;
use std::time::Duration;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use zeroize::Zeroize;

// ---------------------------------------------------------------------------------------------
// SPAKE2 (BoringSSL spake25519.cc)
// ---------------------------------------------------------------------------------------------

/// Titik M dan N BoringSSL (komentar `encoded:` di spake25519.cc).
pub const SPAKE_M_ENCODED: [u8; 32] = hex32("5ada7e4bf6ddd9adb6626d32131c6b5c51a1e347a3478f53cfcf441b88eed12e");
pub const SPAKE_N_ENCODED: [u8; 32] = hex32("10e3df0ae37d8e7a99b5fe74b44672103dbddcbd06af680d71329a11693bc778");

/// `kClientName`/`kServerName` di pairing_auth.cpp memakai sizeof(), jadi NUL ikut.
pub const CLIENT_NAME: &[u8] = b"adb pair client\0";
pub const SERVER_NAME: &[u8] = b"adb pair server\0";

const fn hex32(s: &str) -> [u8; 32] {
  let b = s.as_bytes();
  let mut out = [0u8; 32];
  let mut i = 0;
  while i < 32 {
    out[i] = (nibble(b[2 * i]) << 4) | nibble(b[2 * i + 1]);
    i += 1;
  }
  out
}

const fn nibble(c: u8) -> u8 {
  match c {
    b'0'..=b'9' => c - b'0',
    b'a'..=b'f' => c - b'a' + 10,
    _ => panic!("hex"),
  }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Role {
  /// Klien adb (host) = alice: memakai M untuk menyamarkan pesannya.
  Alice,
  /// Server pairing di perangkat = bob: memakai N.
  Bob,
}

fn point(encoded: &[u8; 32]) -> EdwardsPoint {
  CompressedEdwardsY(*encoded).decompress().expect("titik SPAKE2 konstanta")
}

/// `w·P` dengan w = skalar password BoringSSL setelah "password scalar hack" (w' = w + k·l agar
/// w' kelipatan 8). Karena w' ≡ w (mod l) dan w' ≡ 0 (mod 8), w'·P = w·(komponen orde-l dari P)
/// = (w·8⁻¹)·(8P). Bentuk ini memakai aritmetika skalar dalek (waktu konstan) dan hasilnya sama
/// persis dengan perkalian bilangan bulat w'·P (diuji di `tests::password_mask_equals_integer_mul`).
fn password_mask(w: &Scalar, p: &EdwardsPoint) -> EdwardsPoint {
  let inv8 = Scalar::from(8u8).invert();
  (w * inv8) * p.mul_by_cofactor()
}

pub struct Spake2 {
  role: Role,
  my_name: Vec<u8>,
  their_name: Vec<u8>,
  /// Skalar acak r (tereduksi). Kunci privat BoringSSL = 8r sebagai bilangan bulat.
  r: Scalar,
  w: Scalar,
  password_hash: [u8; 64],
  my_msg: [u8; 32],
}

impl Drop for Spake2 {
  fn drop(&mut self) {
    self.r.zeroize();
    self.w.zeroize();
    self.password_hash.zeroize();
  }
}

impl Spake2 {
  /// `random64` = 64 byte acak (BoringSSL: RAND_bytes lalu x25519_sc_reduce).
  pub fn new(role: Role, my_name: &[u8], their_name: &[u8], password: &[u8], random64: &[u8; 64]) -> Spake2 {
    let r = Scalar::from_bytes_mod_order_wide(random64);
    let password_hash: [u8; 64] = Sha512::digest(password).into();
    let w = Scalar::from_bytes_mod_order_wide(&password_hash);
    // P = (8r)·B. B berorde l, jadi sama dengan (8r mod l)·B.
    let p_point = ED25519_BASEPOINT_POINT * (r * Scalar::from(8u8));
    let mask_base = match role {
      Role::Alice => point(&SPAKE_M_ENCODED),
      Role::Bob => point(&SPAKE_N_ENCODED),
    };
    let pstar = p_point + password_mask(&w, &mask_base);
    Spake2 {
      role,
      my_name: my_name.to_vec(),
      their_name: their_name.to_vec(),
      r,
      w,
      password_hash,
      my_msg: pstar.compress().to_bytes(),
    }
  }

  pub fn message(&self) -> [u8; 32] {
    self.my_msg
  }

  /// SPAKE2_process_msg: 64 byte kunci. Gagal bila pesan lawan bukan titik kurva.
  pub fn finish(&self, their_msg: &[u8]) -> Result<[u8; 64], String> {
    if their_msg.len() != 32 {
      return Err("ADB_PAIR_BAD_MSG".into());
    }
    let mut enc = [0u8; 32];
    enc.copy_from_slice(their_msg);
    let qstar = CompressedEdwardsY(enc).decompress().ok_or_else(|| "ADB_PAIR_BAD_MSG".to_string())?;
    let their_base = match self.role {
      Role::Alice => point(&SPAKE_N_ENCODED),
      Role::Bob => point(&SPAKE_M_ENCODED),
    };
    let q_ext = qstar - password_mask(&self.w, &their_base);
    // (8r)·Q = r·(8Q); 8Q selalu di subgrup orde l sehingga r tereduksi boleh dipakai.
    let dh = (q_ext.mul_by_cofactor() * self.r).compress().to_bytes();

    let mut sha = Sha512::new();
    let lp = |sha: &mut Sha512, d: &[u8]| {
      sha.update((d.len() as u64).to_le_bytes());
      sha.update(d);
    };
    match self.role {
      Role::Alice => {
        lp(&mut sha, &self.my_name);
        lp(&mut sha, &self.their_name);
        lp(&mut sha, &self.my_msg);
        lp(&mut sha, their_msg);
      }
      Role::Bob => {
        lp(&mut sha, &self.their_name);
        lp(&mut sha, &self.my_name);
        lp(&mut sha, their_msg);
        lp(&mut sha, &self.my_msg);
      }
    }
    lp(&mut sha, &dh);
    lp(&mut sha, &self.password_hash);
    Ok(sha.finalize().into())
  }
}

// ---------------------------------------------------------------------------------------------
// HKDF-SHA256 (RFC 5869) dan AES-128-GCM pairing_auth
// ---------------------------------------------------------------------------------------------

pub fn hkdf_sha256(salt: Option<&[u8]>, ikm: &[u8], info: &[u8], len: usize) -> Vec<u8> {
  assert!(len <= 255 * 32);
  let zeros = [0u8; 32];
  let mut ext = <Hmac<Sha256> as Mac>::new_from_slice(salt.unwrap_or(&zeros)).expect("hmac key");
  ext.update(ikm);
  let prk = ext.finalize().into_bytes();
  let mut out = Vec::with_capacity(len);
  let mut t: Vec<u8> = Vec::new();
  let mut counter = 1u8;
  while out.len() < len {
    let mut m = <Hmac<Sha256> as Mac>::new_from_slice(&prk).expect("hmac key");
    m.update(&t);
    m.update(info);
    m.update(&[counter]);
    t = m.finalize().into_bytes().to_vec();
    out.extend_from_slice(&t);
    counter = counter.wrapping_add(1);
  }
  out.truncate(len);
  out
}

pub const HKDF_INFO: &[u8] = b"adb pairing_auth aes-128-gcm key";

/// Aes128Gcm di aes_128_gcm.cpp: nonce 12 byte = nomor urut u64 little-endian di 8 byte pertama,
/// nomor urut kirim dan terima terpisah, mulai dari 0.
pub struct PairingCipher {
  cipher: aes_gcm::Aes128Gcm,
  enc_seq: u64,
  dec_seq: u64,
}

fn nonce_for(seq: u64) -> [u8; 12] {
  let mut n = [0u8; 12];
  n[..8].copy_from_slice(&seq.to_le_bytes());
  n
}

impl PairingCipher {
  pub fn from_spake_key(key_material: &[u8]) -> PairingCipher {
    use aes_gcm::KeyInit;
    let mut key = hkdf_sha256(None, key_material, HKDF_INFO, 16);
    let cipher = aes_gcm::Aes128Gcm::new_from_slice(&key).expect("aes key 16");
    key.zeroize();
    PairingCipher { cipher, enc_seq: 0, dec_seq: 0 }
  }

  pub fn encrypt(&mut self, plain: &[u8]) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::Aead;
    let n = nonce_for(self.enc_seq);
    let out = self.cipher.encrypt((&n).into(), plain).map_err(|_| "ADB_PAIR_CRYPTO".to_string())?;
    self.enc_seq += 1;
    Ok(out)
  }

  pub fn decrypt(&mut self, sealed: &[u8]) -> Result<Vec<u8>, String> {
    use aes_gcm::aead::Aead;
    let n = nonce_for(self.dec_seq);
    let out = self.cipher.decrypt((&n).into(), sealed).map_err(|_| "ADB_PAIR_WRONG_CODE".to_string())?;
    self.dec_seq += 1;
    Ok(out)
  }
}

// ---------------------------------------------------------------------------------------------
// Paket dan PeerInfo
// ---------------------------------------------------------------------------------------------

pub const PAIR_HEADER_VERSION: u8 = 1;
pub const TYPE_SPAKE2_MSG: u8 = 0;
pub const TYPE_PEER_INFO: u8 = 1;
pub const MAX_PEER_INFO_SIZE: usize = 8192;
pub const MAX_PAIR_PAYLOAD: u32 = (MAX_PEER_INFO_SIZE * 2) as u32;
pub const PEER_RSA_PUB_KEY: u8 = 0;
pub const PEER_DEVICE_GUID: u8 = 1;
pub const EXPORTED_KEY_SIZE: usize = 64;
/// `kExportedKeyLabel = "adb-label\0"` (tls_connection.cpp).
pub const EXPORTED_KEY_LABEL: &[u8] = b"adb-label\0";

pub fn encode_pair_header(kind: u8, len: u32) -> [u8; 6] {
  let l = len.to_be_bytes();
  [PAIR_HEADER_VERSION, kind, l[0], l[1], l[2], l[3]]
}

/// Kembalikan (tipe, panjang). Aturan sama dengan ReadHeader AOSP.
pub fn decode_pair_header(raw: &[u8; 6]) -> Result<(u8, u32), String> {
  if raw[0] != PAIR_HEADER_VERSION {
    return Err("ADB_PAIR_PROTOCOL: versi header".into());
  }
  if raw[1] != TYPE_SPAKE2_MSG && raw[1] != TYPE_PEER_INFO {
    return Err("ADB_PAIR_PROTOCOL: tipe paket".into());
  }
  let len = u32::from_be_bytes([raw[2], raw[3], raw[4], raw[5]]);
  if len == 0 || len > MAX_PAIR_PAYLOAD {
    return Err("ADB_PAIR_PROTOCOL: panjang paket".into());
  }
  Ok((raw[1], len))
}

/// PeerInfo { u8 type; u8 data[8191]; } — isi diakhiri NUL (sisanya nol).
pub fn build_peer_info(kind: u8, data: &[u8]) -> Result<Vec<u8>, String> {
  if data.len() > MAX_PEER_INFO_SIZE - 2 {
    return Err("ADB_PAIR_PROTOCOL: PeerInfo terlalu panjang".into());
  }
  let mut out = vec![0u8; MAX_PEER_INFO_SIZE];
  out[0] = kind;
  out[1..1 + data.len()].copy_from_slice(data);
  Ok(out)
}

pub fn parse_peer_info(raw: &[u8]) -> Result<(u8, Vec<u8>), String> {
  if raw.len() != MAX_PEER_INFO_SIZE {
    return Err("ADB_PAIR_PROTOCOL: ukuran PeerInfo".into());
  }
  if raw[0] != PEER_RSA_PUB_KEY && raw[0] != PEER_DEVICE_GUID {
    return Err("ADB_PAIR_PROTOCOL: tipe PeerInfo".into());
  }
  let body = &raw[1..];
  // AOSP memperlakukan data sebagai string ber-NUL; tanpa NUL sama sekali = pesan rusak.
  let end = body.iter().position(|&b| b == 0).ok_or("ADB_PAIR_PROTOCOL: PeerInfo tanpa NUL")?;
  Ok((raw[0], body[..end].to_vec()))
}

/// Kode pairing dari layar "Sambungkan dengan kode": tepat 6 digit (spasi diabaikan).
pub fn normalize_pair_code(code: &str) -> Result<String, String> {
  let c: String = code.chars().filter(|c| !c.is_whitespace()).collect();
  if c.len() == 6 && c.bytes().all(|b| b.is_ascii_digit()) {
    Ok(c)
  } else {
    Err("ADB_PAIR_BAD_CODE".into())
  }
}

// ---------------------------------------------------------------------------------------------
// Sertifikat X.509 self-signed dari kunci adb (mirip GenerateX509Certificate AOSP)
// ---------------------------------------------------------------------------------------------

fn der(tag: u8, content: &[u8]) -> Vec<u8> {
  let mut out = vec![tag];
  let n = content.len();
  if n < 0x80 {
    out.push(n as u8);
  } else {
    let bytes = n.to_be_bytes();
    let skip = bytes.iter().position(|&b| b != 0).unwrap_or(bytes.len() - 1);
    out.push(0x80 | (bytes.len() - skip) as u8);
    out.extend_from_slice(&bytes[skip..]);
  }
  out.extend_from_slice(content);
  out
}

fn der_seq(parts: &[&[u8]]) -> Vec<u8> {
  der(0x30, &parts.concat())
}

const OID_SHA256_RSA: &[u8] = &[0x2a, 0x86, 0x48, 0x86, 0xf7, 0x0d, 0x01, 0x01, 0x0b];

fn rdn(oid: &[u8], value: &str) -> Vec<u8> {
  der(0x31, &der_seq(&[&der(0x06, oid), &der(0x0c, value.as_bytes())]))
}

/// Nama C=US, O=Android, CN=Adb (sama dengan AOSP).
fn adb_name() -> Vec<u8> {
  der_seq(&[
    &rdn(&[0x55, 0x04, 0x06], "US"),
    &rdn(&[0x55, 0x04, 0x0a], "Android"),
    &rdn(&[0x55, 0x04, 0x03], "Adb"),
  ])
}

/// Sertifikat v3, SHA256withRSA, berlaku 2020-01-01 s/d 2049-12-31 (tanggal tetap: tidak
/// bergantung jam perangkat; adbd tidak memeriksa masa berlaku, ia hanya membaca kunci publik).
pub fn adb_certificate_der(key: &RsaPrivateKey) -> Result<Vec<u8>, String> {
  use rsa::pkcs8::EncodePublicKey;
  let spki = key
    .to_public_key()
    .to_public_key_der()
    .map_err(|e| format!("ADB_CERT: {e}"))?
    .as_bytes()
    .to_vec();
  let alg = der_seq(&[&der(0x06, OID_SHA256_RSA), &[0x05, 0x00]]);
  let validity = der_seq(&[&der(0x17, b"200101000000Z"), &der(0x17, b"491231235959Z")]);
  let basic_constraints = der_seq(&[
    &der(0x06, &[0x55, 0x1d, 0x13]),
    &der(0x01, &[0xff]),
    &der(0x04, &der_seq(&[&der(0x01, &[0xff])])),
  ]);
  let key_usage = der_seq(&[
    &der(0x06, &[0x55, 0x1d, 0x0f]),
    &der(0x01, &[0xff]),
    // keyCertSign | cRLSign | digitalSignature
    &der(0x04, &der(0x03, &[0x01, 0x86])),
  ]);
  let extensions = der(0xa3, &der_seq(&[&basic_constraints, &key_usage]));
  let name = adb_name();
  let tbs = der_seq(&[
    &der(0xa0, &der(0x02, &[0x02])),
    &der(0x02, &[0x01]),
    &alg,
    &name,
    &validity,
    &name,
    &spki,
    &extensions,
  ]);
  let digest = Sha256::digest(&tbs);
  let sig = key.sign(Pkcs1v15Sign::new::<Sha256>(), &digest).map_err(|e| format!("ADB_CERT: {e}"))?;
  let mut bits = vec![0u8];
  bits.extend_from_slice(&sig);
  Ok(der_seq(&[&tbs, &alg, &der(0x03, &bits)]))
}

// ---------------------------------------------------------------------------------------------
// TLS (rustls, penyedia ring di semua platform)
// ---------------------------------------------------------------------------------------------

/// ring dipakai di semua platform (sudah ada di Cargo.lock; aws-lc-rs di Windows butuh NASM/cmake).
/// rustls 0.23.48 menandai fungsi ini deprecated hanya karena ring belum punya kex pasca-kuantum;
/// adbd memakai X25519 biasa sehingga tidak berpengaruh.
#[allow(deprecated)]
pub fn crypto_provider() -> Arc<rustls::crypto::CryptoProvider> {
  Arc::new(rustls::crypto::ring::default_provider())
}

/// Sertifikat perangkat tidak diperiksa (AOSP: `SetCertVerifyCallback` → selalu 1; kunci perangkat
/// tidak pernah dipertukarkan saat pairing sehingga tidak ada yang bisa dicocokkan). Tanda tangan
/// handshake tetap diverifikasi terhadap sertifikat yang dikirim.
#[derive(Debug)]
pub struct AnyServerCert(pub Arc<rustls::crypto::CryptoProvider>);

impl rustls::client::danger::ServerCertVerifier for AnyServerCert {
  fn verify_server_cert(
    &self,
    _end_entity: &rustls::pki_types::CertificateDer<'_>,
    _intermediates: &[rustls::pki_types::CertificateDer<'_>],
    _server_name: &rustls::pki_types::ServerName<'_>,
    _ocsp: &[u8],
    _now: rustls::pki_types::UnixTime,
  ) -> Result<rustls::client::danger::ServerCertVerified, rustls::Error> {
    Ok(rustls::client::danger::ServerCertVerified::assertion())
  }

  fn verify_tls12_signature(
    &self,
    message: &[u8],
    cert: &rustls::pki_types::CertificateDer<'_>,
    dss: &rustls::DigitallySignedStruct,
  ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
    rustls::crypto::verify_tls12_signature(message, cert, dss, &self.0.signature_verification_algorithms)
  }

  fn verify_tls13_signature(
    &self,
    message: &[u8],
    cert: &rustls::pki_types::CertificateDer<'_>,
    dss: &rustls::DigitallySignedStruct,
  ) -> Result<rustls::client::danger::HandshakeSignatureValid, rustls::Error> {
    rustls::crypto::verify_tls13_signature(message, cert, dss, &self.0.signature_verification_algorithms)
  }

  fn supported_verify_schemes(&self) -> Vec<rustls::SignatureScheme> {
    self.0.signature_verification_algorithms.supported_schemes()
  }
}

/// Konfigurasi klien TLS 1.3 dengan sertifikat kunci adb (dipakai pairing dan STLS).
pub fn client_config(key: &RsaPrivateKey) -> Result<Arc<rustls::ClientConfig>, String> {
  let cert = adb_certificate_der(key)?;
  let pkcs8 = crate::sinaps_adb::key_to_der(key)?;
  let provider = crypto_provider();
  let cfg = rustls::ClientConfig::builder_with_provider(provider.clone())
    .with_protocol_versions(&[&rustls::version::TLS13])
    .map_err(|e| format!("ADB_TLS_CONFIG: {e}"))?
    .dangerous()
    .with_custom_certificate_verifier(Arc::new(AnyServerCert(provider)))
    .with_client_auth_cert(
      vec![rustls::pki_types::CertificateDer::from(cert)],
      rustls::pki_types::PrivateKeyDer::Pkcs8(pkcs8.into()),
    )
    .map_err(|e| format!("ADB_TLS_CONFIG: {e}"))?;
  Ok(Arc::new(cfg))
}

fn server_name_for(host: &str) -> rustls::pki_types::ServerName<'static> {
  let h = host.trim_start_matches('[').trim_end_matches(']');
  match h.parse::<std::net::IpAddr>() {
    Ok(ip) => rustls::pki_types::ServerName::IpAddress(ip.into()),
    Err(_) => rustls::pki_types::ServerName::try_from(h.to_string())
      .unwrap_or_else(|_| rustls::pki_types::ServerName::IpAddress(std::net::Ipv4Addr::LOCALHOST.into())),
  }
}

fn host_of(address: &str) -> &str {
  match address.rfind(':') {
    Some(i) => &address[..i],
    None => address,
  }
}

pub type ClientTls = tokio_rustls::client::TlsStream<TcpStream>;

fn tls_error(e: std::io::Error) -> String {
  format!("ADB_TLS_HANDSHAKE_FAILED: {e}")
}

/// Jabat tangan TLS sebagai klien adb di atas socket yang sudah terbuka (pairing dan STLS).
pub async fn tls_client(tcp: TcpStream, address: &str, key: &RsaPrivateKey) -> Result<ClientTls, String> {
  let cfg = client_config(key)?;
  let connector = tokio_rustls::TlsConnector::from(cfg);
  tokio::time::timeout(Duration::from_secs(15), connector.connect(server_name_for(host_of(address)), tcp))
    .await
    .map_err(|_| "ADB_TLS_TIMEOUT".to_string())?
    .map_err(tls_error)
}

// ---------------------------------------------------------------------------------------------
// Alur pairing (klien)
// ---------------------------------------------------------------------------------------------

async fn write_packet<S: AsyncWrite + Unpin>(s: &mut S, kind: u8, payload: &[u8]) -> Result<(), String> {
  let mut buf = encode_pair_header(kind, payload.len() as u32).to_vec();
  buf.extend_from_slice(payload);
  s.write_all(&buf).await.map_err(|e| format!("ADB_PAIR_IO: {e}"))?;
  s.flush().await.map_err(|e| format!("ADB_PAIR_IO: {e}"))
}

/// Baca satu paket. EOF tepat di awal header = perangkat menutup sambungan (biasanya kode salah:
/// perangkat gagal mendekripsi PeerInfo kita lalu memutus tanpa membalas).
pub async fn read_packet<S: AsyncRead + Unpin>(s: &mut S, expect: u8) -> Result<Vec<u8>, String> {
  let mut raw = [0u8; 6];
  if let Err(e) = s.read_exact(&mut raw).await {
    return Err(if e.kind() == std::io::ErrorKind::UnexpectedEof {
      "ADB_PAIR_CLOSED".to_string()
    } else {
      format!("ADB_PAIR_IO: {e}")
    });
  }
  let (kind, len) = decode_pair_header(&raw)?;
  if kind != expect {
    return Err("ADB_PAIR_PROTOCOL: tipe paket tak terduga".into());
  }
  let mut data = vec![0u8; len as usize];
  s.read_exact(&mut data).await.map_err(|e| format!("ADB_PAIR_IO: {e}"))?;
  Ok(data)
}

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResult {
  /// GUID perangkat dari PeerInfo balasan (boleh kosong bila perangkat mengirim tipe lain).
  pub guid: String,
  /// Sidik jari kunci adb kita yang kini dipercaya perangkat.
  pub fingerprint: String,
}

/// Langkah protokol di atas aliran TLS yang sudah terbuka. Dipisah agar bisa diuji dengan server
/// tiruan dan agar galat tiap langkah jelas.
pub async fn pair_over<S: AsyncRead + AsyncWrite + Unpin>(
  tls: &mut S,
  password: &[u8],
  pubkey_string: &str,
  random64: &[u8; 64],
) -> Result<String, String> {
  let spake = Spake2::new(Role::Alice, CLIENT_NAME, SERVER_NAME, password, random64);
  write_packet(tls, TYPE_SPAKE2_MSG, &spake.message()).await?;
  let theirs = read_packet(tls, TYPE_SPAKE2_MSG).await?;
  let mut key_material = spake.finish(&theirs)?;
  let mut cipher = PairingCipher::from_spake_key(&key_material);
  key_material.zeroize();

  let info = build_peer_info(PEER_RSA_PUB_KEY, pubkey_string.as_bytes())?;
  let sealed = cipher.encrypt(&info)?;
  write_packet(tls, TYPE_PEER_INFO, &sealed).await?;
  let reply = match read_packet(tls, TYPE_PEER_INFO).await {
    Err(e) if e == "ADB_PAIR_CLOSED" || e.starts_with("ADB_PAIR_IO") => return Err("ADB_PAIR_WRONG_CODE".into()),
    other => other?,
  };
  let plain = cipher.decrypt(&reply)?;
  let (kind, data) = parse_peer_info(&plain)?;
  Ok(if kind == PEER_DEVICE_GUID { String::from_utf8_lossy(&data).into_owned() } else { String::new() })
}

/// `adb pair host:port kode` dengan kunci adb milik app.
pub async fn pair(address: &str, code: &str, key: &RsaPrivateKey) -> Result<PairResult, String> {
  let code = normalize_pair_code(code)?;
  let addr = crate::sinaps_adb::normalize_pair_address(address)?;
  let tcp = tokio::time::timeout(Duration::from_secs(8), TcpStream::connect(&addr))
    .await
    .map_err(|_| "ADB_CONNECT_TIMEOUT".to_string())?
    .map_err(|e| format!("ADB_CONNECT_FAILED: {e}"))?;
  let _ = tcp.set_nodelay(true);
  let mut tls = tls_client(tcp, &addr, key).await?;
  let mut password = code.into_bytes();
  let mut exported = [0u8; EXPORTED_KEY_SIZE];
  tls
    .get_ref()
    .1
    .export_keying_material(&mut exported, EXPORTED_KEY_LABEL, None)
    .map_err(|e| format!("ADB_TLS_EXPORT: {e}"))?;
  password.extend_from_slice(&exported);
  exported.zeroize();
  let mut random64 = [0u8; 64];
  rand::RngCore::fill_bytes(&mut rand::rngs::OsRng, &mut random64);
  let pubkey = crate::sinaps_adb::adb_pubkey_string(&key.to_public_key())?;
  let res = tokio::time::timeout(Duration::from_secs(20), pair_over(&mut tls, &password, &pubkey, &random64))
    .await
    .map_err(|_| "ADB_PAIR_TIMEOUT".to_string());
  password.zeroize();
  random64.zeroize();
  let guid = res??;
  let _ = tls.shutdown().await;
  Ok(PairResult { guid, fingerprint: crate::sinaps_adb::pubkey_fingerprint(&key.to_public_key())? })
}

/// Sidik jari SHA-256 sertifikat (heksadesimal) — untuk pesan galat dan uji.
pub fn cert_fingerprint(cert_der: &[u8]) -> String {
  Sha256::digest(cert_der).iter().map(|b| format!("{b:02x}")).collect()
}

/// Modulus kunci publik sebagai base64 (dipakai server tiruan untuk mencocokkan kunci).
pub fn modulus_b64(key: &rsa::RsaPublicKey) -> String {
  base64::engine::general_purpose::STANDARD.encode(key.n().to_bytes_be())
}

#[cfg(test)]
mod tests {
  use super::*;

  fn unhex(s: &str) -> Vec<u8> {
    (0..s.len()).step_by(2).map(|i| u8::from_str_radix(&s[i..i + 2], 16).unwrap()).collect()
  }

  #[test]
  fn hkdf_rfc5869_case1() {
    let ikm = [0x0bu8; 22];
    let salt = unhex("000102030405060708090a0b0c");
    let info = unhex("f0f1f2f3f4f5f6f7f8f9");
    let okm = hkdf_sha256(Some(&salt), &ikm, &info, 42);
    assert_eq!(okm, unhex("3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865"));
  }

  #[test]
  fn hkdf_rfc5869_case3_empty_salt_info() {
    let ikm = [0x0bu8; 22];
    let okm = hkdf_sha256(None, &ikm, &[], 42);
    assert_eq!(okm, unhex("8da4e775a563c18f715f802a063c5a31b8a11f5c5ee1879ec3454e5f3c738d2d9d201395faa4b61a96c8"));
  }

  #[test]
  fn spake_points_match_boringssl_tables() {
    // Elemen pertama kSpakeMSmallPrecomp/kSpakeNSmallPrecomp = koordinat x titik itu sendiri.
    let m = point(&SPAKE_M_ENCODED);
    let n = point(&SPAKE_N_ENCODED);
    assert_eq!(m.compress().to_bytes(), SPAKE_M_ENCODED);
    assert_eq!(n.compress().to_bytes(), SPAKE_N_ENCODED);
    // Titik BoringSSL TIDAK di subgrup orde l (alasan "password scalar hack").
    assert!(!m.is_torsion_free());
    assert!(!n.is_torsion_free());
  }

  /// Perkalian bilangan bulat 256-bit biasa (double-and-add, waktu tidak konstan; hanya untuk uji).
  fn int_mul(p: &EdwardsPoint, k_le: &[u8; 32]) -> EdwardsPoint {
    let mut acc = EdwardsPoint::default();
    for i in (0..256).rev() {
      acc = acc + acc;
      if (k_le[i / 8] >> (i % 8)) & 1 == 1 {
        acc += p;
      }
    }
    acc
  }

  /// w' BoringSSL: tambahkan l, 2l, 4l sesuai bit 0..2 (spake25519.cc).
  fn boring_password_scalar(w: &Scalar) -> [u8; 32] {
    // l = 2^252 + 27742317777372353535851937790883648493 (little-endian).
    let l: [u8; 32] = hex32("edd3f55c1a631258d69cf7a2def9de1400000000000000000000000000000010");
    let add = |a: &mut [u8; 32], b: &[u8; 32]| {
      let mut carry = 0u16;
      for i in 0..32 {
        let s = a[i] as u16 + b[i] as u16 + carry;
        a[i] = s as u8;
        carry = s >> 8;
      }
      assert_eq!(carry, 0);
    };
    let mut s = w.to_bytes();
    let mut order = l;
    for bit in [1u8, 2, 4] {
      if s[0] & bit == bit {
        add(&mut s, &order);
      }
      let o = order;
      add(&mut order, &o);
    }
    assert_eq!(s[0] & 7, 0);
    s
  }

  #[test]
  fn password_mask_equals_integer_mul() {
    for seed in 0u8..12 {
      let h: [u8; 64] = Sha512::digest([seed]).into();
      let w = Scalar::from_bytes_mod_order_wide(&h);
      let wp = boring_password_scalar(&w);
      for p in [point(&SPAKE_M_ENCODED), point(&SPAKE_N_ENCODED)] {
        assert_eq!(password_mask(&w, &p), int_mul(&p, &wp), "seed {seed}");
      }
    }
  }

  #[test]
  fn dh_equals_integer_mul_with_torsion_point() {
    // Q dengan komponen torsi: (8r)·Q harus sama dengan r·(8Q).
    let r = Scalar::from_bytes_mod_order_wide(&[7u8; 64]);
    let q = point(&SPAKE_M_ENCODED) + ED25519_BASEPOINT_POINT;
    let mut k = (r * Scalar::from(1u8)).to_bytes();
    // 8r sebagai bilangan bulat (left_shift_3, tanpa reduksi).
    let mut carry = 0u8;
    for b in k.iter_mut() {
      let nb = (*b << 3) | carry;
      carry = *b >> 5;
      *b = nb;
    }
    assert_eq!(carry, 0);
    assert_eq!(q.mul_by_cofactor() * r, int_mul(&q, &k));
  }

  #[test]
  fn spake_alice_bob_agree_and_mismatch_differs() {
    let a = Spake2::new(Role::Alice, CLIENT_NAME, SERVER_NAME, b"123456xyz", &[1u8; 64]);
    let b = Spake2::new(Role::Bob, SERVER_NAME, CLIENT_NAME, b"123456xyz", &[2u8; 64]);
    let ka = a.finish(&b.message()).unwrap();
    let kb = b.finish(&a.message()).unwrap();
    assert_eq!(ka, kb);
    let c = Spake2::new(Role::Bob, SERVER_NAME, CLIENT_NAME, b"654321xyz", &[2u8; 64]);
    let kc = c.finish(&a.message()).unwrap();
    let ka2 = a.finish(&c.message()).unwrap();
    assert_ne!(kc, ka2);
  }

  #[test]
  fn spake_rejects_bad_message() {
    let a = Spake2::new(Role::Alice, CLIENT_NAME, SERVER_NAME, b"1", &[1u8; 64]);
    assert!(a.finish(&[0u8; 31]).is_err());
    // y = 2 bukan titik kurva Ed25519.
    let mut bad = [0u8; 32];
    bad[0] = 2;
    assert!(a.finish(&bad).is_err());
  }

  #[test]
  fn spake_fixed_vector_matches_python_reference() {
    // Dihitung dengan tools/rs-harness-pair/ref_spake2.py (port Python langsung dari
    // spake25519.cc dengan aritmetika bilangan bulat, tanpa trik skalar).
    let a = Spake2::new(Role::Alice, CLIENT_NAME, SERVER_NAME, b"123456", &[0x11u8; 64]);
    let b = Spake2::new(Role::Bob, SERVER_NAME, CLIENT_NAME, b"123456", &[0x22u8; 64]);
    let am = "0217169d8949c1dc9fb329389e4ac43642ffe40e30c40937c80baf364c0bc837";
    let bm = "711caacf0a733bad2eb43ee53459aee57f773c5cd93d83c2cbfe7ff056b4a28e";
    let key = "755837a97b274f676d8347985013fb25452f642b041af4113ac990308910dc9ac3df62a775385f717e3cb29709017d59bdc61fa97e48c0845f367f508ff394cf";
    assert_eq!(hex(&a.message()), am);
    assert_eq!(hex(&b.message()), bm);
    assert_eq!(hex(&a.finish(&b.message()).unwrap()), key);
  }

  fn hex(b: &[u8]) -> String {
    b.iter().map(|x| format!("{x:02x}")).collect()
  }

  #[test]
  fn cipher_roundtrip_and_nonce_layout() {
    let km = [9u8; 64];
    let mut a = PairingCipher::from_spake_key(&km);
    let mut b = PairingCipher::from_spake_key(&km);
    let s1 = a.encrypt(b"satu").unwrap();
    let s2 = a.encrypt(b"satu").unwrap();
    assert_ne!(s1, s2, "nonce harus naik");
    assert_eq!(b.decrypt(&s1).unwrap(), b"satu");
    assert_eq!(b.decrypt(&s2).unwrap(), b"satu");
    assert!(b.decrypt(&s1).is_err(), "urutan ulang ditolak");
    // Nonce pertama = 12 byte nol.
    use aes_gcm::aead::Aead;
    use aes_gcm::KeyInit;
    let key = hkdf_sha256(None, &km, HKDF_INFO, 16);
    let c = aes_gcm::Aes128Gcm::new_from_slice(&key).unwrap();
    assert_eq!(c.encrypt((&[0u8; 12]).into(), b"satu".as_ref()).unwrap(), s1);
    assert_eq!(nonce_for(1)[0], 1);
  }

  #[test]
  fn pair_header_rules() {
    assert_eq!(encode_pair_header(TYPE_PEER_INFO, 8208), [1, 1, 0, 0, 0x20, 0x10]);
    assert_eq!(decode_pair_header(&[1, 0, 0, 0, 0, 32]).unwrap(), (0, 32));
    assert!(decode_pair_header(&[2, 0, 0, 0, 0, 32]).is_err());
    assert!(decode_pair_header(&[1, 2, 0, 0, 0, 32]).is_err());
    assert!(decode_pair_header(&[1, 0, 0, 0, 0, 0]).is_err());
    assert!(decode_pair_header(&[1, 1, 0, 0, 0x40, 0x01]).is_err());
    assert!(decode_pair_header(&[1, 1, 0, 0, 0x40, 0x00]).is_ok());
  }

  #[test]
  fn peer_info_layout() {
    let p = build_peer_info(PEER_RSA_PUB_KEY, b"QUFB sinaps@hub").unwrap();
    assert_eq!(p.len(), 8192);
    assert_eq!(p[0], 0);
    assert_eq!(&p[1..16], b"QUFB sinaps@hub");
    assert!(p[16..].iter().all(|&b| b == 0));
    assert_eq!(parse_peer_info(&p).unwrap(), (0, b"QUFB sinaps@hub".to_vec()));
    assert!(build_peer_info(0, &[b'a'; 8191]).is_err());
    assert!(parse_peer_info(&p[..100]).is_err());
    let mut bad = p.clone();
    bad[0] = 7;
    assert!(parse_peer_info(&bad).is_err());
    let mut full = p.clone();
    full[1..].fill(b'a');
    assert!(parse_peer_info(&full).is_err());
  }

  #[test]
  fn pair_code_rules() {
    assert_eq!(normalize_pair_code(" 123 456 ").unwrap(), "123456");
    assert!(normalize_pair_code("12345").is_err());
    assert!(normalize_pair_code("12345a").is_err());
    assert!(normalize_pair_code("１２３４５６").is_err());
  }
}

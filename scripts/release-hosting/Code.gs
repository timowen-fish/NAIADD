// Separate read-only NAIADD Release Snapshot web app.
// Script property: NAIADD_RELEASE_FILE_<version> = private Drive file ID.
// Never set a key, credential, raw data file, or arbitrary file ID in a URL.
function doGet(e) {
  try {
    var version = e && e.parameter && e.parameter.version;
    if (typeof version !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(version))
      return response({ok:false,error:"Release snapshot unavailable"});
    var id = PropertiesService.getScriptProperties().getProperty("NAIADD_RELEASE_FILE_" + version);
    if (!id) return response({ok:false,error:"Release snapshot unavailable"});
    var payload = JSON.parse(DriveApp.getFileById(id).getBlob().getDataAsString("UTF-8"));

    if (!payload || payload.format !== "NAIADD_AES_256_CBC_HMAC_SHA256_V1" ||
        typeof payload.iv !== "string" || payload.iv.length !== 24 || !validBase64(payload.iv) ||
        typeof payload.hmac !== "string" || payload.hmac.length !== 44 || !validBase64(payload.hmac) ||
        typeof payload.ciphertext !== "string" || !payload.ciphertext || !validBase64(payload.ciphertext))
      return response({ok:false,error:"Release snapshot unavailable"});
    // Never forward extra file fields, including accidentally supplied secrets.
    return response({format:payload.format,iv:payload.iv,ciphertext:payload.ciphertext,hmac:payload.hmac});
  } catch (_) {
    return response({ok:false,error:"Release snapshot unavailable"});
  }
}
function response(value) {
  return ContentService.createTextOutput(JSON.stringify(value)).setMimeType(ContentService.MimeType.JSON);
}

function validBase64(s) {
  if (!s.length || s.length % 4 || /[^A-Za-z0-9+/=]/.test(s)) return false;
  var padding = s.indexOf("=");
  return padding === -1 || padding === s.length - 1 || (padding === s.length - 2 && s.slice(-2) === "==");
}

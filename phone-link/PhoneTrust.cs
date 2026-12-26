using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using System.Net;

namespace ClaspLink;

// No bearer tokens, prompts, model IDs or file permissions persist. The
// certificate private key stays protected by Windows DPAPI for this user.
internal sealed class PhoneTrust(string directory,bool laptop=false) {
    internal static PhoneTrust Default {get;}=new(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"CLASP-Link"));
    internal static PhoneTrust Laptop {get;}=new(Path.Combine(
        Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData),"CLASP-Link"),true);
    internal bool IsLaptop {get;}=laptop;
    private readonly string file=Path.Combine(directory,laptop?"laptop.v1":"phone.v1");
    private sealed record Stored(string Ip,int Port,byte[] Pfx,string Key);
    internal bool Saved => File.Exists(file);
    internal void Forget()=>File.Delete(file);

    internal (X509Certificate2 certificate,int port,string key) Read(IPAddress ip){
        try {
            byte[] plain=ProtectedData.Unprotect(File.ReadAllBytes(file),null,DataProtectionScope.CurrentUser);
            try{
                var stored=JsonSerializer.Deserialize<Stored>(plain)!;
                try {
                    if(stored.Ip!=ip.ToString())throw new UserError("Select the original adapter or forget this device and pair again.");
                    var cert=X509CertificateLoader.LoadPkcs12(stored.Pfx,null,X509KeyStorageFlags.UserKeySet);
                    if(cert.NotAfter.ToUniversalTime()<=DateTime.UtcNow){
                        cert.Dispose();
                        throw new UserError("This sharing certificate expired. Forget the device and pair again.");
                    }
                    return (cert,stored.Port,stored.Key);
                }finally{CryptographicOperations.ZeroMemory(stored.Pfx);}
            }finally{CryptographicOperations.ZeroMemory(plain);}
        }catch(UserError){throw;}
        catch{throw new UserError("Could not open this pairing. Forget the device and pair again.");}
    }

    internal void Save(IPAddress ip,int port,X509Certificate2 cert,string key){
        Directory.CreateDirectory(directory);
        byte[] pfx=cert.Export(X509ContentType.Pfx);
        try {
            byte[] data=JsonSerializer.SerializeToUtf8Bytes(new Stored(ip.ToString(),port,pfx,key));
            try{
                var encrypted=ProtectedData.Protect(data,null,DataProtectionScope.CurrentUser);
                using var output=new FileStream(file,FileMode.CreateNew,FileAccess.Write,FileShare.None);
                output.Write(encrypted);
                output.Flush(true);
            }finally{CryptographicOperations.ZeroMemory(data);}
        }finally{CryptographicOperations.ZeroMemory(pfx);}
    }

    internal static bool Verify(string publicKey,string purpose,string pin,string challenge,string proof){
        try{
            if(publicKey.Length>256||proof.Length>128)return false;
            using var ec=ECDsa.Create();
            var encoded=Convert.FromBase64String(publicKey);
            ec.ImportSubjectPublicKeyInfo(encoded,out int used);
            if(used!=encoded.Length || ec.ExportParameters(false).Curve.Oid.Value!=ECCurve.NamedCurves.nistP256.Oid.Value)
                return false;
            var bytes=Encoding.UTF8.GetBytes($"CLASP2\n{purpose}\n{pin}\n{challenge}");
            return ec.VerifyData(bytes,Convert.FromBase64String(proof),HashAlgorithmName.SHA256,
                DSASignatureFormat.Rfc3279DerSequence);
        }catch(Exception e)when(e is CryptographicException or FormatException or ArgumentException){return false;}
    }
}

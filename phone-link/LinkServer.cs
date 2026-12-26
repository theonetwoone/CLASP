using System.Net;
using System.Net.NetworkInformation;
using System.Security.Cryptography;
using System.Security.Cryptography.X509Certificates;
using System.Text;
using System.Text.Json;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Server.Kestrel.Core;
using Microsoft.Extensions.DependencyInjection;
using Microsoft.Extensions.Logging;

namespace ClaspLink;

internal sealed class UserError(string message) : Exception(message);
internal delegate Task<bool> Confirmation(string title, string body, CancellationToken stop);

internal sealed class LinkServer : IAsyncDisposable {
    private readonly IPAddress address;
    private readonly bool laptop;
    private readonly bool tailnet;
    private readonly SharedFolder? folder;
    private Inference? inference;
    private readonly PhoneTrust? trust;
    private string? trustedKey,challenge;
    private IPAddress? challenger;
    private long challengeUntil;
    private string pin="";
    private CancellationTokenSource? activeGrant;
    private Task? keepAwake;
    internal bool Remembered=>trustedKey!=null;
    private readonly Confirmation ask;
    private readonly Action<string> note;
    private readonly Action<bool> changed;
    private readonly CancellationTokenSource stop=new();
    private WebApplication? app;
    private X509Certificate2? cert;
    private string? pass, token;
    private IPAddress? peer;
    private int inUse, disposed;
    private long deadline;
    public string? PairingCode { get; private set; }
    public bool Paired => Volatile.Read(ref token)!=null&&!stop.IsCancellationRequested&&(UntilStopped||SecondsLeft>0);
    public bool UntilStopped => Interlocked.Read(ref deadline)==0 && Volatile.Read(ref token)!=null;
    public int SecondsLeft => (int)(Math.Max(0,Interlocked.Read(ref deadline)-Environment.TickCount64+999)/1000);
    public int Port {get; private set;}

    public static bool Private(IPAddress ip){
        var b=ip.GetAddressBytes();
        return b.Length==4 && (b[0]==10 || b[0]==192&&b[1]==168 || b[0]==172&&b[1]>=16&&b[1]<=31);
    }

    internal static bool TailnetRange(IPAddress ip){
        var b=ip.GetAddressBytes();
        return b.Length==4&&b[0]==100&&(b[1]&0xc0)==0x40;
    }

    // IP range alone is insufficient. Windows also uses this range for carrier
    // NAT. Match the tunnel device description, never an editable adapter alias.
    internal static bool Tailscale(NetworkInterface nic,IPAddress ip){
        if(!TailnetRange(ip)||nic.OperationalStatus!=OperationalStatus.Up||
           !System.Text.RegularExpressions.Regex.IsMatch(nic.Description,@"\ATailscale Tunnel(?: #\d+)?\z",System.Text.RegularExpressions.RegexOptions.IgnoreCase))return false;
        using var service=Microsoft.Win32.Registry.LocalMachine.OpenSubKey(@"SYSTEM\CurrentControlSet\Services\Tailscale");
        return service?.GetValue("ImagePath") is string handler&&
            handler.Contains(@"\tailscaled.exe",StringComparison.OrdinalIgnoreCase)&&
            nic.GetIPProperties().UnicastAddresses.Any(entry=>ip.Equals(entry.Address));
    }

    private bool PeerAllowed(IPAddress from) =>
        address.Equals(IPAddress.Loopback)?from.Equals(IPAddress.Loopback):tailnet?TailnetRange(from):Private(from);

    private static string B64(byte[] bytes)=>Convert.ToBase64String(bytes).TrimEnd('=').Replace('+','-').Replace('/','_');
    private static string Secret()=>B64(RandomNumberGenerator.GetBytes(32));
    private static bool Valid(HttpRequest r,string? secret){
        string v=r.Headers.Authorization.ToString();
        return secret!=null && v.Length==50 && v.StartsWith("Bearer ",StringComparison.Ordinal)
            && CryptographicOperations.FixedTimeEquals(Encoding.ASCII.GetBytes(v[7..]),Encoding.ASCII.GetBytes(secret));
    }

    internal LinkServer(IPAddress address, SharedFolder? folder,Confirmation ask,Action<string> note,Action<bool> changed,Inference? inference=null,PhoneTrust? trust=null,bool laptop=false){
        this.laptop=laptop;
        if(laptop&&(folder!=null||inference==null))throw new UserError("Laptop pairing shares only a loaded model.");
        if(laptop&&!inference!.Laptop)throw new UserError("Open the updated Clasped controller and reload the model for laptop sharing.");
        if(trust!=null&&trust.IsLaptop!=laptop)throw new UserError("Choose the matching device type.");
        tailnet=laptop&&TailnetRange(address)&&NetworkInterface.GetAllNetworkInterfaces().Any(nic=>Tailscale(nic,address));
        if(!Private(address)&&!address.Equals(IPAddress.Loopback)&&!tailnet)throw new UserError("Choose a private network or a connected Tailscale adapter.");
        if((folder==null)==(inference==null))throw new UserError("Choose a folder or the loaded model.");
        this.inference=inference;
        this.trust=inference==null?null:trust;
        this.address=address;this.folder=folder;this.ask=ask;this.note=note;this.changed=changed;
    }

    private void Deadline(TimeSpan duration){
        Interlocked.Exchange(ref deadline,duration==Timeout.InfiniteTimeSpan?0:Environment.TickCount64+(long)duration.TotalMilliseconds);
        stop.CancelAfter(Remembered?Timeout.InfiniteTimeSpan:duration);
    }
    private X509Certificate2 NewCertificate(){
        using var key=RSA.Create(2048);
        var req=new CertificateRequest("CN=CLASP Link",key,HashAlgorithmName.SHA256,RSASignaturePadding.Pkcs1);
        var san=new SubjectAlternativeNameBuilder();
        san.AddIpAddress(address);req.CertificateExtensions.Add(san.Build());
        req.CertificateExtensions.Add(new X509BasicConstraintsExtension(false,false,0,true));
        req.CertificateExtensions.Add(new X509KeyUsageExtension(X509KeyUsageFlags.DigitalSignature|X509KeyUsageFlags.KeyEncipherment,true));
        req.CertificateExtensions.Add(new X509EnhancedKeyUsageExtension(new OidCollection { new("1.3.6.1.5.5.7.3.1") },true));
        using var generated=req.CreateSelfSigned(DateTimeOffset.UtcNow.AddMinutes(-5),DateTimeOffset.UtcNow.AddYears(1));
        // Schannel needs a usable private key container on Windows. The disposable
        // import is never placed in the user's trusted roots or persisted as a PFX.
        var pfx=generated.Export(X509ContentType.Pfx);
        try {return X509CertificateLoader.LoadPkcs12(pfx,null,X509KeyStorageFlags.UserKeySet|
            (trust==null?X509KeyStorageFlags.DefaultKeySet:X509KeyStorageFlags.Exportable));}
        finally {CryptographicOperations.ZeroMemory(pfx);}
    }

    public async Task Start(){
        if(app!=null)throw new InvalidOperationException();
        int port=0;
        if(trust?.Saved==true)(cert,port,trustedKey)=trust.Read(address);
        else cert=NewCertificate();
        pin=B64(cert.GetCertHash(HashAlgorithmName.SHA256));
        var b=WebApplication.CreateEmptyBuilder(new WebApplicationOptions{
            Args=Array.Empty<string>(),ContentRootPath=AppContext.BaseDirectory,ApplicationName=typeof(LinkServer).Assembly.GetName().Name
        });
        b.Logging.ClearProviders();
        b.WebHost.UseKestrel(k=>{
            k.AddServerHeader=false;
            k.Limits.MaxConcurrentConnections=6;
            k.Limits.MaxRequestBodySize=65536;
            k.Limits.MaxRequestHeadersTotalSize=8192;
            k.Limits.RequestHeadersTimeout=TimeSpan.FromSeconds(8);
            k.Limits.KeepAliveTimeout=TimeSpan.FromSeconds(8);
            k.Listen(address,port,l=>{l.Protocols=HttpProtocols.Http1;l.UseHttps(cert);});
        });
        app=b.Build();
        app.Run(Handle);
        await app.StartAsync(stop.Token);
        Port=new Uri(app.Urls.Single()).Port;
        if(!Remembered){
            pass=Secret();
            PairingCode=$"{(trust==null&&!laptop?"CLASP1":"CLASP2")}|{address}|{Port}|{pin}|{pass}";
            Deadline(TimeSpan.FromMinutes(5));
        }
        stop.Token.Register(()=>{token=null;pass=null;PairingCode=null;changed(false);});
        if(inference!=null)keepAwake=MaintainModel(stop.Token);
    }

    private async Task MaintainModel(CancellationToken ct){
        // A status request keeps the existing worker warm. Ignore the result here.
        // Only a phone request may adopt a changed binding after a model switch.
        using var timer=new PeriodicTimer(TimeSpan.FromMinutes(2));
        try {
            while(await timer.WaitForNextTickAsync(ct)){
                if(!Paired||Volatile.Read(ref inUse)!=0)continue;
                try {await inference!.Refresh(ct,true);}
                catch(OperationCanceledException) when(ct.IsCancellationRequested){return;}
                catch(Exception){/* No loading or switching. The phone checks availability before use. */}
            }
        }catch(OperationCanceledException) when(ct.IsCancellationRequested){}
    }

    private async Task Grant(IPAddress from,HttpResponse res,bool untilStopped,CancellationToken ct){
        // Older phones display a timed permission. Honor that promise on the server too.
        var duration=untilStopped?Timeout.InfiniteTimeSpan:TimeSpan.FromMinutes(15);
        ct.ThrowIfCancellationRequested();
        activeGrant?.Cancel();
        activeGrant?.Dispose();
        activeGrant=new CancellationTokenSource(duration);
        pass=null;PairingCode=null;peer=from;Deadline(duration);token=Secret();
        note("Paired with "+from);changed(true);
        await res.WriteAsJsonAsync(new{ok=true,name=Environment.MachineName,laptop,remembered=Remembered,
            workspace=folder==null?"Model only":Path.GetFileName(folder.Root),
            tools=folder==null?Array.Empty<string>():folder.Tools.ToArray(),
            inference=inference?.Capabilities(untilStopped),token,untilStopped,
            remainingMs=untilStopped?0:SecondsLeft*1000},ct);
    }
    private void Disconnect(){
        if(!Remembered){stop.Cancel();return;}
        token=null;peer=null;
        activeGrant?.Cancel();
        note((laptop?"Laptop":"Phone")+" disconnected. Model sharing remains enabled.");
        changed(true);
    }

    private async Task Handle(HttpContext ctx) {
        HttpRequest req=ctx.Request;
        HttpResponse res=ctx.Response;
        bool disconnect=false;
        res.Headers.CacheControl="no-store";
        res.Headers.Connection="close";
        res.Headers.XContentTypeOptions="nosniff";
        IPAddress? from=ctx.Connection.RemoteIpAddress;
        string path=req.Path.Value??"";
        bool generating=inference!=null&&path=="/v1/infer";
        bool challengeRequest=Remembered&&path=="/v1/challenge";
        bool reconnect=Remembered&&path=="/v1/reconnect";
        if(!req.IsHttps || from==null || from.Equals(IPAddress.None) ||
            !PeerAllowed(from) || req.Method!="POST" || !req.HasJsonContentType() ||
            req.Headers.ContainsKey("Origin") || req.QueryString.HasValue || req.ContentLength is null or <1 ||
            req.ContentLength>(generating?Inference.Limit:64000)){
            res.StatusCode=400;return;
        }
        if(!challengeRequest&&!reconnect&&path!="/v1/pair" && path!="/v1/disconnect" &&
            !(path=="/v1/call"&&folder!=null) && !(path=="/v1/model"&&inference!=null) && !generating){
            res.StatusCode=404;return;
        }
        bool pairing=path=="/v1/pair";
        if(!challengeRequest&&!reconnect&&!(pairing ? Valid(req,pass) : from.Equals(peer) && Valid(req,token))){
            res.StatusCode=401;return;
        }
        if(Interlocked.CompareExchange(ref inUse,1,0)!=0){
            if(path=="/v1/disconnect") {res.StatusCode=204;Disconnect();}
            else await res.WriteAsJsonAsync(new{ok=false,error="A request is in progress."});
            return;
        }
        using var tokenSource=CancellationTokenSource.CreateLinkedTokenSource(stop.Token,ctx.RequestAborted,
            pairing||challengeRequest||reconnect?CancellationToken.None:activeGrant?.Token??CancellationToken.None);
        if(challengeRequest||reconnect)tokenSource.CancelAfter(TimeSpan.FromSeconds(30));
        var ct=tokenSource.Token;
        try {
            if(stop.IsCancellationRequested || (!challengeRequest&&!reconnect&&!UntilStopped&&SecondsLeft==0)){res.StatusCode=410;return;}
            if(generating){
                var limits=ctx.Features.Get<Microsoft.AspNetCore.Http.Features.IHttpMaxRequestBodySizeFeature>();
                if(limits!=null&&!limits.IsReadOnly)limits.MaxRequestBodySize=Inference.Limit;
            }
            using var doc=await JsonDocument.ParseAsync(req.Body,new JsonDocumentOptions{MaxDepth=generating?(laptop?48:9):5},ct);
            if(doc.RootElement.ValueKind!=JsonValueKind.Object)throw new UserError("Expected a JSON object.");
            bool continuous=doc.RootElement.TryGetProperty("untilStopped",out var lifetime)&&lifetime.ValueKind==JsonValueKind.True;
            if(pairing||reconnect){
                bool laptopRequest=doc.RootElement.TryGetProperty("laptop",out var device)&&device.ValueKind==JsonValueKind.True;
                if(laptopRequest!=laptop||(laptop&&!continuous)){res.StatusCode=401;return;}
            }
            if(challengeRequest){
                challenge=Secret();challenger=from;challengeUntil=Environment.TickCount64+30000;
                await res.WriteAsJsonAsync(new{ok=true,challenge},ct);
                return;
            }
            if(reconnect){
                string? value=challenge;
                challenge=null;
                if(value==null||!from.Equals(challenger)||Environment.TickCount64>=challengeUntil||
                   !PhoneTrust.Verify(trustedKey!,"resume",pin,value,SharedFolder.Field(doc.RootElement,"proof",128))){
                    res.StatusCode=401;return;
                }
                (inference,_)=await inference!.Refresh(ct,true);
                await Grant(from,res,continuous,ct);
                return;
            }
            if(pairing){
                if(!Valid(req,pass)){res.StatusCode=401;return;}
                if(!continuous)tokenSource.CancelAfter(TimeSpan.FromSeconds(50));
                string? publicKey=null;
                if(trust!=null||laptop){
                    publicKey=SharedFolder.Field(doc.RootElement,"key",256);
                    if(!PhoneTrust.Verify(publicKey,"pair",pin,pass!,SharedFolder.Field(doc.RootElement,"proof",128))){
                        res.StatusCode=401;return;
                    }
                }
                string duration=continuous?"Access lasts until you disconnect, stop sharing or close Link.":"This phone requests 15 minutes of access.";
                string deviceName=laptop?"laptop":"phone";
                // A one-time laptop key is discarded after this session. Saving
                // it on the PC would lock future pairings behind a stale key.
                // Phones use the existing CLASP2 host-controlled trust contract.
                var saveTrust=trust!=null&&(!laptop||
                    (doc.RootElement.TryGetProperty("remember",out var remember)&&remember.ValueKind==JsonValueKind.True));
                var grant=inference!=null
                    ? $"Use this PC's loaded model?\r\n{inference.Summary}\r\n\r\nInference uses your GPU. No PC files or tools will be shared. New tasks follow the loaded model."+
                        (saveTrust?$"\r\n\r\nThis {deviceName} can reconnect whenever you enable sharing. You can forget it at any time.":"")
                    : $"Share {folder!.Root}?\r\n\r\nTools  •  {string.Join(", ",folder.Tools)}";
                if(laptop)grant+="\r\nThe laptop sends prompts, tool definitions and results to this PC. Tools run on the laptop. The PC streams output back.";
                grant+="\r\n\r\n"+duration;
                string title=(saveTrust?"Remember this ":"Pair this ")+(laptop?"laptop?":"phone?");
                if(!await ask(title, $"A device at {from} entered your pairing code.\r\n\r\n{grant}\r\n\r\nOnly approve the device you are pairing right now.",ct)){
                    disconnect=true;
                    throw new UserError("Pairing declined or timed out on the PC. Start a new session.");
                }
                if(inference!=null)await inference.Refresh(ct,false);
                ct.ThrowIfCancellationRequested();
                if(saveTrust){
                    trust!.Save(address,Port,cert!,publicKey!);
                    trustedKey=publicKey;
                }
                await Grant(from,res,continuous,ct);
                return;
            }
            if(!Valid(req,token) || !from.Equals(peer)){res.StatusCode=401;return;}
            if(path=="/v1/disconnect"){
                disconnect=true;
                await res.WriteAsJsonAsync(new{ok=true},ct);return;
            }
            if(inference!=null){
                if(generating){
                    note("Generating • "+inference.Model);
                    await inference.Generate(doc.RootElement,res,ct,laptop);
                    note("Completed • "+inference.Model);
                }else{
                    bool busy;
                    (inference,busy)=await inference.Refresh(ct,true);
                    await res.WriteAsJsonAsync(new{ok=true,laptop,remembered=Remembered,inference=inference.Capabilities(UntilStopped),busy},ct);
                }
                return;
            }
            string val=SharedFolder.Field(doc.RootElement,"tool",30);
            if(!folder!.Tools.Contains(val))throw new UserError("This tool is disabled on the PC.");
            note("Requested • "+val);
            string text=await folder.Execute(val,doc.RootElement,ask,ct);
            ct.ThrowIfCancellationRequested();
            await res.WriteAsJsonAsync(new{ok=true,text},ct);
            note("Returned • "+val);
        } catch(Exception e){
            if(res.HasStarted){ctx.Abort();return;}
            if(ctx.RequestAborted.IsCancellationRequested)return;
            string msg=e switch{
                UserError x=>x.Message, OperationCanceledException=>"PC request cancelled or timed out.",
                JsonException=>"Invalid request.", UnauthorizedAccessException=>"Access denied by Windows.",
                _=>inference!=null?"The PC model stopped responding. Check Clasped on the PC.":
                    "The PC could not complete this action. Check the workspace, access and selected tools."
            };
            note("Action stopped • "+msg);
            await res.WriteAsJsonAsync(new {ok=false,error=msg},ctx.RequestAborted);
        } finally{
            try {if(disconnect)Disconnect();}
            finally {Interlocked.Exchange(ref inUse,0);}
        }
    }

    public async ValueTask DisposeAsync(){
        if(Interlocked.Exchange(ref disposed,1)!=0)return;
        stop.Cancel();token=null;pass=null;PairingCode=null;
        if(keepAwake!=null)await keepAwake;
        if(app!=null){
            try {using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(4));await app.StopAsync(timeout.Token);}
            catch(OperationCanceledException){}
            finally {await app.DisposeAsync();}
        }
        cert?.Dispose();activeGrant?.Dispose();stop.Dispose();
    }
}

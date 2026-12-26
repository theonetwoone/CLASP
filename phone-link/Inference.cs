using System.Buffers.Binary;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json;
using System.Text.RegularExpressions;
using Microsoft.AspNetCore.Http;

namespace ClaspLink;

// Local IPC has no general HTTP proxy, user-supplied path, filesystem action
// or method for switching workers. The generation handle stays on this PC.
internal sealed class Inference {
    internal const int Limit = 16 * 1024 * 1024;
    private readonly string generation;
    private readonly string suffix;
    internal readonly string Model;
    internal readonly bool Vision;
    internal readonly bool Laptop;
    internal readonly bool Busy;
    internal readonly string Binding=Guid.NewGuid().ToString("N");
    internal readonly int Context, Output;
    // Link 1.1 clients reject a response advertising more than 32K tokens.
    internal object Capabilities(bool extended) => new {model=Model,vision=Vision,contextTokens=Context,
        maxOutputTokens=extended?Output:Math.Min(Output,32768),binding=Binding};
    internal string Summary => $"{Model} • {(Vision?"Text + images":"Text only")} • {Context:N0} context";

    private Inference(JsonElement info,string suffix){
        this.suffix=suffix;
        generation=info.GetProperty("generation").GetString()??"";
        Model=info.GetProperty("model").GetString()??"";
        Vision=info.GetProperty("vision").GetBoolean();
        Laptop=info.TryGetProperty("laptop",out var laptop)&&laptop.ValueKind==JsonValueKind.True;
        Busy=info.GetProperty("busy").GetBoolean();
        Context=info.GetProperty("contextTokens").GetInt32();
        Output=info.TryGetProperty("extendedOutputTokens",out var extended)?extended.GetInt32():info.GetProperty("maxOutputTokens").GetInt32();
        if(!Regex.IsMatch(generation,@"\A[a-f0-9]{64}\z") || !Regex.IsMatch(Model,@"\Aqwen4-[a-z0-9-]{1,60}\z")
           || Context is <4096 or >1048576 || Output<1 || Output>=Context)
            throw new UserError("Invalid Clasped capabilities.");
    }
    private static async Task<NamedPipeClientStream> Connect(string suffix, CancellationToken ct){
        using var user=WindowsIdentity.GetCurrent();
        var name="CLASP.Inference."+user.User!.Value+suffix;
        var stream=new NamedPipeClientStream(".",name,PipeDirection.InOut,
            PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly,TokenImpersonationLevel.Anonymous);
        try {
            await stream.ConnectAsync(2500,ct);
            return stream;
        }catch{
            stream.Dispose();
            ct.ThrowIfCancellationRequested();
            throw new UserError("Open the updated Clasped runtime and load a model on this PC.");
        }
    }

    private static async Task Send(Stream stream,object req,CancellationToken ct){
        var bytes=JsonSerializer.SerializeToUtf8Bytes(req,new JsonSerializerOptions {
            Encoder=System.Text.Encodings.Web.JavaScriptEncoder.UnsafeRelaxedJsonEscaping
        });
        if(bytes.Length>Limit)throw new UserError("Use fewer images or a shorter message.");
        var length=new byte[4];
        BinaryPrimitives.WriteInt32LittleEndian(length,bytes.Length);
        await stream.WriteAsync(length,ct);
        await stream.WriteAsync(bytes,ct);
    }
    private static async Task<JsonElement> Read(Stream stream,CancellationToken ct){
        var header=new byte[4];
        await stream.ReadExactlyAsync(header,ct);
        int n=BinaryPrimitives.ReadInt32LittleEndian(header);
        if(n is <2 or >2000000)throw new UserError("Unexpected response from Clasped.");
        var bytes=new byte[n];
        await stream.ReadExactlyAsync(bytes,ct);
        var item=JsonSerializer.Deserialize<JsonElement>(bytes);
        if(item.TryGetProperty("error",out var error))
            throw new UserError(error.GetString()??"Inference stopped.");
        return item;
    }

    internal static async Task<Inference> Current(CancellationToken ct,string suffix=""){
        using var limit=CancellationTokenSource.CreateLinkedTokenSource(ct);
        limit.CancelAfter(TimeSpan.FromSeconds(6));
        using var pipe=await Connect(suffix,limit.Token);
        await Send(pipe,new {op="status"},limit.Token);
        return new Inference(await Read(pipe,limit.Token),suffix);
    }

    internal async Task<(Inference model,bool busy)> Refresh(CancellationToken ct,bool follow){
        var current=await Current(ct,suffix);
        if(generation==current.generation)return (this,current.Busy);
        if(!follow)throw new UserError("The PC model changed. Review it again.");
        return (current,current.Busy);
    }

    private static readonly HashSet<string> LaptopOptions = new(StringComparer.Ordinal) {
        "tools","tool_choice","reasoning_effort","stream_options","temperature","top_p","top_k",
        "min_p","presence_penalty","repeat_penalty"
    };

    internal async Task Generate(JsonElement input,HttpResponse output,CancellationToken ct,bool laptop=false){
        if(!input.TryGetProperty("binding",out var binding)||binding.GetString()!=Binding)
            throw new UserError("The PC model changed. Pause and review the task again.");
        if(!input.TryGetProperty("model",out var model) || model.GetString()!=Model ||
            !input.TryGetProperty("messages",out var messages) || messages.ValueKind!=JsonValueKind.Array ||
            !input.TryGetProperty("max_tokens",out var max) || !max.TryGetInt32(out int tokens) || tokens<1 || tokens>Output ||
            !input.TryGetProperty("stream",out var streaming) || streaming.ValueKind!=JsonValueKind.True)
            throw new UserError("Check the selected model and message budget.");
        if(laptop&&!Laptop)throw new UserError("Restart the updated Clasped controller and load your model again.");
        var request=new Dictionary<string,object>{
            ["op"]=laptop?"laptop":"infer",["generation"]=generation,["model"]=Model,
            ["messages"]=messages,["max_tokens"]=tokens,["stream"]=true};
        HashSet<string> seen=new(StringComparer.Ordinal);
        foreach(var field in input.EnumerateObject()){
            if(!seen.Add(field.Name))throw new UserError("Duplicate request field.");
            if(field.Name is "binding" or "model" or "messages" or "max_tokens" or "stream")continue;
            if(!laptop||!LaptopOptions.Contains(field.Name))throw new UserError("Unsupported model option.");
            request.Add(field.Name,field.Value);
        }
        using var pipe=await Connect(suffix,ct);
        await Send(pipe,request,ct);
        var first=await Read(pipe,ct);
        if(!first.GetProperty("ok").GetBoolean())throw new UserError("Inference was not accepted.");
        output.ContentType="text/event-stream; charset=utf-8";
        await output.StartAsync(ct);
        while(true){
            var evt=await Read(pipe,ct);
            var choices=evt.GetProperty("choices");
            var done=choices.GetArrayLength()!=0&&choices[0].GetProperty("finish_reason").ValueKind==JsonValueKind.String;
            await output.WriteAsync("data: "+evt.GetRawText()+"\n\n",ct);
            if(done&&laptop)await output.WriteAsync("data: [DONE]\n\n",ct);
            await output.Body.FlushAsync(ct);
            if(done)return;
        }
    }
}

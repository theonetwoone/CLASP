using ClaspLink;
using System.Net;
using System.Buffers.Binary;
using System.IO.Pipes;
using System.Security.Principal;
using System.Text.Json;

var scratch=Directory.CreateTempSubdirectory("CLASP-Laptop-loop-");
var trust=new PhoneTrust(scratch.FullName,true);
var mobileTrust=new PhoneTrust(scratch.FullName);
using var timeout=new CancellationTokenSource(TimeSpan.FromSeconds(60));
var ct=timeout.Token;
var suffix=".test."+Guid.NewGuid().ToString("N");
using var user=WindowsIdentity.GetCurrent();
var pipeName="CLASP.Inference."+user.User!.Value+suffix;
var generation=new string('a',64);
string id="qwen4-abliterated-vision";
async Task Loop(){
   while(!ct.IsCancellationRequested){
       await using var p=new NamedPipeServerStream(pipeName,PipeDirection.InOut,1,PipeTransmissionMode.Byte,PipeOptions.Asynchronous|PipeOptions.CurrentUserOnly);
       await p.WaitForConnectionAsync(ct);
       async Task Send(object msg){
           var b=JsonSerializer.SerializeToUtf8Bytes(msg);
           await p.WriteAsync(BitConverter.GetBytes(b.Length),ct);
           await p.WriteAsync(b,ct);await p.FlushAsync(ct);
       }
       byte[] header=new byte[4];
       await p.ReadExactlyAsync(header,ct);
       int length=BinaryPrimitives.ReadInt32LittleEndian(header);
       if(length<2||length>16*1024*1024)throw new Exception("bad header");
       var body=new byte[length];
       await p.ReadExactlyAsync(body,ct);
       var request=JsonSerializer.Deserialize<JsonElement>(body);
       string op=request.GetProperty("op").GetString()!;
       if(op=="status"){
           await Send(new {ok=true,laptop=true,generation,model=id,vision=true,busy=false,contextTokens=204800,maxOutputTokens=32768,extendedOutputTokens=204799});
       }else{
           if(op!="laptop"||request.GetProperty("generation").GetString()!=generation)throw new Exception("Unexpected opcode");
           // When the test driver opts in, validate the synthetic model input
           // in the actual Clasped worker too. Never retain real task data.
           if(args.Contains("--validate")){
               var runner = new System.Diagnostics.ProcessStartInfo(Environment.GetEnvironmentVariable("CLASP_TEST_PYTHON") ?? "python.exe"){
                   UseShellExecute=false, CreateNoWindow=true, RedirectStandardInput=true, RedirectStandardError=true,
                   ArgumentList={"-I","-B","scripts/laptop-fixture/validate.py"}
               };
               using var proc=System.Diagnostics.Process.Start(runner)!;
               await proc.StandardInput.WriteAsync(request.GetRawText());
               proc.StandardInput.Close();
               var errors=await proc.StandardError.ReadToEndAsync(ct);
               await proc.WaitForExitAsync(ct);
               if(proc.ExitCode!=0)throw new Exception("Worker rejected test input. "+errors);
           }
           await Send(new {ok=true});
           object? no=null;
           await Send(new {choices=new[]{new {index=0,delta=new{reasoning_content="Fixture reasoning"},finish_reason=no}}});
           bool tools=request.TryGetProperty("tools",out var list)&&list.GetArrayLength()>0&&request.GetProperty("messages").EnumerateArray().Last().GetProperty("role").GetString()!="tool";
           if(tools){
               string name=list[0].GetProperty("function").GetProperty("name").GetString()!;
               await Send(new {choices=new[]{new {index=0,delta=new{tool_calls=new[]{new {index=0,type="function",id="call_123",function=new {name,arguments="{}"}}}},finish_reason=no}}});
           }else{
               await Send(new {choices=new[]{new {index=0,delta=new{content="Local test"},finish_reason=no}}});
           }
           await Send(new {choices=Array.Empty<int>(),usage=new{prompt_tokens=24,completion_tokens=8,total_tokens=32}});
           await Send(new {choices=new[]{new {index=0,delta=new{},finish_reason=tools?"tool_calls":"stop"}}});
       }
       try{await p.ReadExactlyAsync(header.AsMemory(),ct);}catch(IOException){}
   }
}
var loop=Loop();
try{
    var model=await Inference.Current(ct,suffix);
    await using var server=new LinkServer(IPAddress.Loopback,null,(title,body,_)=>Task.FromResult(!args.Contains("--deny")&&title.Contains("laptop")&&body.Contains("127.0.0.1")&&body.Contains("No PC files")),_=>{},_=>{},model,args.Contains("--once")?null:trust,true);
    await server.Start();
    Console.WriteLine(server.PairingCode);
    Console.Out.Flush();
    await Console.In.ReadLineAsync().WaitAsync(ct);
    if(mobileTrust.Saved)throw new Exception("Phone record modified");
}finally{
   timeout.Cancel();
   try{await loop;}catch(OperationCanceledException){}
   trust.Forget();
   scratch.Delete();
}

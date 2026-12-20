using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Text;
using System.Text.Json;
using Microsoft.Win32.SafeHandles;

namespace ClaspLink;

/** File tools run in-process. Each opt-in executable uses a fixed invocation and a separate PC prompt. */
internal sealed class SharedFolder {
    public string Root {get;}
    public List<string> Tools {get;} = ["list","read","search"];
    private readonly Dictionary<string,string> paths = new();
    private const int FileLimit=128*1024;
    private static readonly UTF8Encoding StrictUtf8=new(false,true);
    private static readonly HashSet<string> Exclude=new(StringComparer.OrdinalIgnoreCase) {
        "node_modules","id_rsa","id_ed25519","id_ecdsa","credentials","credentials.json","secrets.json",
        "auth.json","token.json","tokens.json","passwords.txt","local.properties","gradle.properties"
    };
    private static readonly HashSet<string> SecretExt=new(StringComparer.OrdinalIgnoreCase){
        ".pfx",".pem",".key",".p12",".keystore",".jks",".kdbx",".ppk",".env",".cer",".der"
    };

    internal SharedFolder(string root,bool git=false,bool test=false,bool codex=false) {
        Root=Path.TrimEndingDirectorySeparator(Path.GetFullPath(root));
        if(!Path.IsPathFullyQualified(root) || Root.StartsWith('\\') || !Directory.Exists(Root) ||
           Directory.GetParent(Root)==null || new DriveInfo(Root[..3]).DriveType!=DriveType.Fixed)
            throw new UserError("Select a local project folder on a fixed drive.");
        for(var dir=new DirectoryInfo(Root);dir!=null;dir=dir.Parent)
            if((dir.Attributes&FileAttributes.ReparsePoint)!=0)
                throw new UserError("Choose a local folder without cloud placeholders, links or junctions.");
        if(git){
            if(!Directory.Exists(Path.Combine(Root,".git")) || IsLink(Path.Combine(Root,".git")))
                throw new UserError("For Git, select a repository root with its own local .git folder.");
            Add("git_status","git.exe");Add("git_diff","git.exe");
        }
        if(test)Add("test","node.exe");
        if(codex)Add("codex","codex.exe");
    }

    private void Add(string operation,string name) {
        string pf=Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles);
        string[] initial=[Path.Combine(pf,"Git","cmd"),Path.Combine(pf,"nodejs")];
        foreach(var d in initial.Concat((Environment.GetEnvironmentVariable("PATH")??"").Split(';'))){
            try{
                string dir=d.Trim().Trim('"');
                if(!Path.IsPathFullyQualified(dir)||dir.StartsWith('\\'))continue;
                string file=Path.GetFullPath(Path.Combine(dir,name));
                if(file.StartsWith(Root+"\\",StringComparison.OrdinalIgnoreCase) || !File.Exists(file) || IsLink(file))continue;
                paths[operation]=file;Tools.Add(operation);return;
            }catch(ArgumentException){}
        }
        throw new UserError($"Cannot locate {name} outside the project. Install it on this PC and reopen Link, or disable this option.");
    }

    internal static string Field(JsonElement req,string name,int max) {
        if(!req.TryGetProperty(name,out var v))return "";
        if(v.ValueKind!=JsonValueKind.String || v.GetString() is not string value || value.Length>max || value.Contains('\0'))
            throw new UserError($"Invalid {name}. Limit is {max} characters.");
        return value;
    }
    private static bool IsLink(string entry)=>(File.GetAttributes(entry)&FileAttributes.ReparsePoint)!=0;

    private static bool AllowedName(string n) {
        if(n.Length==0||n.StartsWith('.')||n.EndsWith('.')||n.Trim()!=n||n.Contains('~')||n.IndexOfAny(Path.GetInvalidFileNameChars())!=-1
            ||Exclude.Contains(n)||SecretExt.Contains(Path.GetExtension(n)))return false;
        string stem=n.Split('.')[0].TrimEnd().ToUpperInvariant();
        if(stem is "CON" or "PRN" or "AUX" or "NUL" or "CONIN$" or "CONOUT$")return false;
        return !(stem.Length==4 && (stem.StartsWith("COM")||stem.StartsWith("LPT")) && char.IsNumber(stem[3]));
    }
    private static bool AllowedEntry(string path){
        const FileAttributes banned=FileAttributes.ReparsePoint|FileAttributes.Hidden|FileAttributes.System|FileAttributes.Offline|FileAttributes.Device;
        return AllowedName(Path.GetFileName(path)) && (File.GetAttributes(path)&banned)==0;
    }
    private string Resolve(string input) {
        string current=Root;
        if(IsLink(Root))throw new UserError("This folder is unavailable.");
        if(input is "" or ".")return Root;
        foreach(string part in input.Replace('\\','/').Split('/')){
            if(!AllowedName(part))throw new UserError("Use a relative workspace path without hidden folders or links.");
            current=Path.Combine(current,part);
            if(!AllowedEntry(current))throw new UserError("This path is unavailable.");
        }
        return current;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct FileInfoNative {
        public uint attrs,cl,ch,al,ah,wl,wh,volume,high,low,links,indexH,indexL;
    }
    [DllImport("kernel32.dll",CharSet=CharSet.Unicode)]
    private static extern uint GetFinalPathNameByHandle(SafeFileHandle h,StringBuilder name,uint size,uint flags);
    [DllImport("kernel32.dll")]
    private static extern bool GetFileInformationByHandle(SafeFileHandle h,out FileInfoNative info);

    private static string Read(string path,CancellationToken ct){
        ct.ThrowIfCancellationRequested();
        using var s=new FileStream(path,FileMode.Open,FileAccess.Read,FileShare.Read);
        var name=new StringBuilder(32768);
        uint len=GetFinalPathNameByHandle(s.SafeFileHandle,name,(uint)name.Capacity,0);
        if(len==0||len>=name.Capacity||!name.ToString().Equals(@"\\?\"+path,StringComparison.OrdinalIgnoreCase)
            ||!GetFileInformationByHandle(s.SafeFileHandle,out var info)||info.links!=1)
            throw new UserError("Linked files are unavailable.");
        if(s.Length>FileLimit)throw new UserError("Choose a UTF-8 text file of up to 128 KiB.");
        byte[] data=new byte[(int)s.Length];
        s.ReadExactly(data);
        if(data.Contains((byte)0))throw new UserError("Binary files are unavailable.");
        try{return StrictUtf8.GetString(data).TrimStart('\uFEFF');}
        catch(DecoderFallbackException){throw new UserError("Choose a UTF-8 text file.");}
    }

    private string Browse(string dir,string? query,CancellationToken ct) {
        if(!Directory.Exists(dir))throw new UserError("Select a folder.");
        bool search=query!=null;
        var queue=new Queue<(string dir,int depth)>();
        queue.Enqueue((dir,0));
        int matches=0,files=0,examined=0;
        var sb=new StringBuilder();
        while(queue.TryDequeue(out var item)){
            ct.ThrowIfCancellationRequested();
            try{
                string location=Resolve(Path.GetRelativePath(Root,item.dir));
                foreach(var file in Directory.EnumerateFileSystemEntries(location)){
                    ct.ThrowIfCancellationRequested();
                    if(++examined>2500 || matches>=(search?80:200) || files>=300 || sb.Length>=60000)
                        return sb+"\n[Limit reached. Open a smaller folder.]";
                    try{
                        if(!AllowedEntry(file))continue;
                        bool isDir=Directory.Exists(file);
                        string rel=Path.GetRelativePath(Root,file).Replace('\\','/');
                        if(!search){
                            sb.AppendLine(rel+(isDir?"/":""));matches++;continue;
                        }
                        if(isDir){
                            if(item.depth<10)queue.Enqueue((file,item.depth+1));
                            continue;
                        }
                        files++;
                        using var lines=new StringReader(Read(file,ct));
                        int row=0;
                        while(lines.ReadLine() is string line){
                            row++;
                            int at=line.IndexOf(query!,StringComparison.OrdinalIgnoreCase);
                            if(at<0)continue;
                            int start=Math.Max(0,at-70);
                            sb.AppendLine($"{rel}:{row}   {line.Substring(start,Math.Min(260,line.Length-start))}");
                            matches++;
                            if(matches>=80 || sb.Length>=60000)return sb+"\n[Result truncated.]";
                        }
                    }catch(Exception e)when(e is IOException or UserError or UnauthorizedAccessException){}
                }
            }catch(Exception e)when(item.depth>0 && e is IOException or UnauthorizedAccessException or UserError){}
        }
        if(search)sb.Append($"\n{matches} matching lines · {files} files checked · UTF-8 up to 128 KiB, 10 levels deep.");
        return sb.Length==0?"No visible entries.":sb.ToString().TrimEnd();
    }

    public async Task<string> Execute(string tool,JsonElement req,Confirmation confirm,CancellationToken ct){
        ct.ThrowIfCancellationRequested();
        if(!Tools.Contains(tool))throw new UserError("This tool is disabled on the PC.");
        var path=Resolve(Field(req,"path",1000));
        switch(tool) {
            case "list":return Browse(path,null,ct);
            case "read":
                if(!File.Exists(path))throw new UserError("Select a file.");
                return Read(path,ct);
            case "search":
                var query=Field(req,"query",250);
                if(string.IsNullOrWhiteSpace(query))throw new UserError("Enter text to find.");
                return Browse(path,query,ct);
        }
        string[] args;
        string warning;
        string? prompt=null;
        string[] git=["--no-optional-locks","-c","core.fsmonitor=false","-c","core.hooksPath=NUL","-c","core.pager=cat"];
        switch(tool){
            case "git_status":
            case "git_diff":
                args=tool=="git_status" ? [..git,"status","--porcelain","--ignore-submodules=all"] :
                    [..git,"diff","--no-ext-diff","--no-textconv","--ignore-submodules=all","--"];
                warning="Git uses repository configuration and can show private changes. Only allow trusted repositories.";break;
            case "test":
                args=["--test"];
                warning="This executes project code as your Windows account. It can write files, access the network and affect other folders. Only allow tests you trust.";break;
            case "codex":
                prompt=Field(req,"prompt",14000);
                if(string.IsNullOrWhiteSpace(prompt) || prompt.Any(c=>char.IsControl(c) && c is not '\n' and not '\r' and not '\t' ||
                    System.Globalization.CharUnicodeInfo.GetUnicodeCategory(c)==System.Globalization.UnicodeCategory.Format))
                    throw new UserError("Enter a plain-text Codex request.");
                args=["exec","--sandbox","read-only","--skip-git-repo-check","--ephemeral","--ignore-user-config","--color","never","-"];
                warning="This uses the signed-in Codex CLI in its read-only sandbox. It may read outside this folder and send context to your provider. Usage limits and charges may apply.";break;
            default:throw new UserError("Unsupported tool.");
        }
        var exe=paths[tool];
        string body=$"{warning}\r\n\r\nYou can review the output before sharing it.\r\n\r\nFolder   {Root}\r\nProgram   {exe}\r\nArguments   {string.Join(" ",args)}";
        if(prompt!=null)body+="\r\n\r\nPhone prompt\r\n"+prompt;
        if(!await confirm($"Run {tool} once?",body,ct))throw new UserError("Declined on the PC.");
        ct.ThrowIfCancellationRequested();
        string result=await Run(exe,args,prompt,ct);
        if(!await confirm("Share this output?", "Review for sensitive data. Allow once sends the following text to the phone.\r\n\r\n"+result,ct))
            throw new UserError("Sharing declined on the PC.");
        return result;
    }

    private async Task<string> Run(string exe,string[] args,string? input,CancellationToken cancel){
        cancel.ThrowIfCancellationRequested();
        var start=new ProcessStartInfo(exe){UseShellExecute=false,CreateNoWindow=true,WorkingDirectory=Root,
            RedirectStandardInput=true,RedirectStandardOutput=true,RedirectStandardError=true,
            StandardInputEncoding=new UTF8Encoding(false),StandardOutputEncoding=Encoding.UTF8,StandardErrorEncoding=Encoding.UTF8};
        start.Environment.Clear();
        foreach(var key in new[]{"SystemRoot","windir","TEMP","TMP","USERPROFILE","APPDATA","LOCALAPPDATA","ProgramData",
            "ProgramFiles","ProgramFiles(x86)","ComSpec","PATHEXT","USERNAME","USERDOMAIN","Path","HOMEDRIVE","HOMEPATH"})
            if(Environment.GetEnvironmentVariable(key) is string value)start.Environment[key]=value;
        start.Environment["GIT_TERMINAL_PROMPT"]="0";
        foreach(string arg in args)start.ArgumentList.Add(arg);
        using var p=Process.Start(start)??throw new UserError("The PC could not start the tool.");
        using var quit=cancel.Register(()=>{try{p.Kill(true);}catch(Exception){}});
        try{
            var output=Drain(p.StandardOutput,55000,cancel);
            var errors=Drain(p.StandardError,input==null?10000:0,cancel);
            if(input!=null)await p.StandardInput.WriteLineAsync(input.AsMemory(),cancel);
            p.StandardInput.Close();
            await p.WaitForExitAsync(cancel);
            await Task.WhenAll(output,errors);
            string text=await output;
            if(input==null)text+="\n"+await errors;
            if(input!=null && string.IsNullOrWhiteSpace(text))
                throw new UserError("Codex returned no answer. Check CLI sign-in and the Windows sandbox on the PC.");
            return $"Exit {p.ExitCode}\r\n{text.TrimEnd()}".Replace('\0','�');
        }finally{if(!p.HasExited)try{p.Kill(true);}catch(Exception){}}
    }
    private static async Task<string> Drain(StreamReader stream,int max,CancellationToken ct){
        var b=new char[4096];var text=new StringBuilder();bool clipped=false;
        int n;
        while((n=await stream.ReadAsync(b.AsMemory(),ct))>0){
            if(n>max-text.Length)clipped=true;
            text.Append(b,0,Math.Min(n,max-text.Length));
        }
        return text+(clipped?"\n[Truncated.]":"");
    }
}

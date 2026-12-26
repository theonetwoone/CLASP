using System.Net;
using System.Net.NetworkInformation;
using System.Text;
using Microsoft.VisualBasic.ApplicationServices;

namespace ClaspLink;

internal static class Program {
    [STAThread]
    public static void Main(string[] args){
        Application.SetHighDpiMode(HighDpiMode.PerMonitorV2);
        Application.SetCompatibleTextRenderingDefault(false);
        new LinkApplication().Run(args);
    }
}

internal sealed class LinkApplication:WindowsFormsApplicationBase {
    public LinkApplication(){
        EnableVisualStyles=true;
        IsSingleInstance=true;
    }
    protected override void OnCreateMainForm(){
        MainForm=new LinkWindow(CommandLineArgs.Contains("--clasped"),CommandLineArgs.Contains("--laptop"));
    }
    protected override void OnStartupNextInstance(StartupNextInstanceEventArgs e){
        if(MainForm is LinkWindow window){
            if(e.CommandLine.Contains("--laptop"))window.PreferModel(true);
            else if(e.CommandLine.Contains("--clasped"))window.PreferModel();
            if(window.WindowState==FormWindowState.Minimized)window.WindowState=FormWindowState.Normal;
            e.BringToForeground=true;
        }
        base.OnStartupNextInstance(e);
    }
}

internal sealed class LinkWindow:Form {
    private static readonly Color Ink=Color.FromArgb(21,23,23),Paper=Color.FromArgb(237,235,227),
        Muted=Color.FromArgb(182,185,178),Lime=Color.FromArgb(217,248,45), PanelColor=Color.FromArgb(43,46,46);
    private readonly Label status,history;
    private readonly Button browse,reload,start,copy,export,end,forget;
    private readonly CheckBox git,node,codex,modelOnly,remember;
    private readonly Label scopeDetails,scopeTitle,optionsTitle,optionsHelp,modelHelp,connectTitle,connectHelp;
    private readonly RadioButton phone,laptop;
    private bool Laptop=>laptop.Checked;
    private string Device=>Laptop?"laptop":"phone";
    private PhoneTrust Trust=>Laptop?PhoneTrust.Laptop:PhoneTrust.Default;
    private readonly ComboBox adapters;
    private readonly TextBox folder,pair;
    private readonly System.Windows.Forms.Timer clock=new(){Interval=500};
    private LinkServer? session;
    private bool starting,closing,stopping;
    private record Adapter(IPAddress Address,string Label) {
        public override string ToString()=>Label;
    }

    private static T Place<T>(Control parent,T c,int x,int y,int width,int height) where T:Control {
        c.SetBounds(x,y,width,height);
        parent.Controls.Add(c);
        return c;
    }
    private Label Caption(string text,int x,int y,int w,int h,Color? color=null,int size=10,bool bold=false) =>
        Place(this,new Label{Text=text,ForeColor=color??Paper,TextAlign=ContentAlignment.MiddleLeft,UseMnemonic=false,
            Font=new Font("Segoe UI",size,bold?FontStyle.Bold:FontStyle.Regular)},x,y,w,h);
    private static Button Key(Control parent,string text,int x,int y,int w,bool primary=false){
        var b=new Button{Text=text,FlatStyle=FlatStyle.Flat,UseVisualStyleBackColor=false,Cursor=Cursors.Hand,
            Font=new Font("Segoe UI",10,FontStyle.Bold),BackColor=primary?Lime:PanelColor,ForeColor=primary?Ink:Paper};
        b.FlatAppearance.BorderSize=0;
        b.EnabledChanged+=(_,_)=>b.BackColor=b.Enabled?(primary?Lime:PanelColor):Color.FromArgb(126,132,126);
        return Place(parent,b,x,y,w,38);
    }
    private CheckBox Opt(string text,int x,int w)=> Place(this,
        new CheckBox{Text=text,ForeColor=Paper,Cursor=Cursors.Hand},x,285,w,28);
    private static TextBox Field(bool multi=false)=>new(){ReadOnly=true,Multiline=multi,WordWrap=true,
        BackColor=PanelColor,ForeColor=Paper,BorderStyle=BorderStyle.FixedSingle,MaxLength=150000,
        Font=new Font("Consolas",10)};

    private RadioButton Mode(string text,int x){
        var tab=new RadioButton{Appearance=Appearance.Button,Text=text,FlatStyle=FlatStyle.Flat,
            TextAlign=ContentAlignment.MiddleCenter,BackColor=PanelColor,ForeColor=Paper,
            Font=new Font("Segoe UI",10,FontStyle.Bold),Cursor=Cursors.Hand};
        tab.FlatAppearance.CheckedBackColor=Lime;
        tab.FlatAppearance.BorderSize=0;
        tab.CheckedChanged+=(_,_)=>tab.ForeColor=tab.Checked?Ink:Paper;
        return Place(this,tab,x,63,291,36);
    }

    public LinkWindow(bool preferModel=false,bool preferLaptop=false){
        SuspendLayout();
        Text="CLASP Link  /  Windows";
        StartPosition=FormStartPosition.CenterScreen;
        AutoScaleDimensions=new SizeF(96,96);AutoScaleMode=AutoScaleMode.Dpi;
        ClientSize=new Size(650,656);
        Font=new Font("Segoe UI",10);
        MinimumSize=new Size(510,410);
        FormBorderStyle=FormBorderStyle.FixedSingle;MaximizeBox=false;
        AutoScroll=true;
        BackColor=Ink;ForeColor=Paper;
        Caption("CLASP   /   LINK",26,14,310,40,Paper,19,true);
        status=Caption("OFFLINE",350,20,270,29,Lime,11,true);
        status.TextAlign=ContentAlignment.MiddleRight;
        scopeTitle=Caption("01    SHARE A PROJECT",28,68,263,26,Lime,10,true);
        modelOnly=Place(this,new CheckBox{Text="Share only the loaded Clasped model",ForeColor=Paper,Cursor=Cursors.Hand},298,68,330,26);
        scopeDetails=Caption("The phone can list, search and read text in this folder. Choose a trusted project.",28,94,596,24,Muted);
        folder=Place(this,Field(),28,131,447,32);
        folder.AccessibleName="Selected project folder";
        folder.PlaceholderText=" Choose a local project folder";
        browse=Key(this,"Choose folder",486,124,136);
        remember=Place(this,new CheckBox{Text="Remember this phone while model sharing is enabled",ForeColor=Paper,Cursor=Cursors.Hand,Checked=true},28,127,448,33);
        forget=Key(this,"Forget phone",486,124,136);
        Caption("02    CHOOSE A PRIVATE NETWORK",28,179,590,26,Lime,10,true);
        adapters=Place(this,new ComboBox{DropDownStyle=ComboBoxStyle.DropDownList,
            FlatStyle=FlatStyle.Flat,BackColor=PanelColor,ForeColor=Paper,AccessibleName="Network adapter"},28,219,447,30);
        reload=Key(this,"Refresh",486,212,136);
        optionsTitle=Caption("03    OPTIONAL TOOLS",28,257,590,24,Lime,10,true);
        git=Opt("Git status and diff",28,193);
        node=Opt("Node.js tests",228,174);
        codex=Opt("Codex  /  read-only",422,200);
        modelHelp=Caption("The model stays loaded while your phone is paired.",28,285,596,28);
        optionsHelp=Caption("",28,312,604,27,Muted,9);
        start=Key(this,"Start pairing   →",28,354,282,true);
        end=Key(this,"Stop and revoke",321,354,301);
        connectTitle=Caption("",28,409,585,25,Lime,10,true);
        connectHelp=Caption("",28,434,597,25,Muted,9);
        pair=Place(this,Field(true),28,466,594,53);
        pair.AccessibleName="One-time pairing code";
        pair.PlaceholderText=" Start pairing to generate a one-time code.";
        pair.MaxLength=250;
        copy=Key(this,"Copy code",28,530,151);
        export=Key(this,"Save as .txt",190,530,151);
        history=Caption("No folder is shared.",356,523,266,56,Muted,9);
        history.AutoEllipsis=true;
        foreach(Control item in Controls)if(item.Top>=68)item.Top+=44;
        phone=Mode("Phone",28);
        laptop=Mode("Laptop  /  model only",331);
        laptop.Checked=preferLaptop;
        phone.Checked=!preferLaptop;
        laptop.CheckedChanged+=(_,_)=>{
            if(Laptop)modelOnly.Checked=true;
            LoadAdapters();
        };
        browse.Click+=(_,_)=>{
            using var picker=new FolderBrowserDialog{Description="Choose the project to share",UseDescriptionForTitle=true,ShowNewFolderButton=false};
            if(picker.ShowDialog(this)!=DialogResult.OK)return;
            folder.Text=picker.SelectedPath;UpdateFields();
        };
        reload.Click+=(_,_)=>LoadAdapters();
        start.Click+=async(_,_)=>await BeginSession();
        end.Click+=async(_,_)=>await StopSession();
        copy.Click+=(_,_)=>{
            try{
                if(session?.PairingCode is string code){
                    Clipboard.SetText(code);
                    history.Text="Copied. Keep clipboard history private.";
                }
            }catch(Exception){history.Text="Could not copy. Select the code manually.";}
        };
        export.Click+=(_,_)=>{
            using var save=new SaveFileDialog{FileName="CLASP-Link.txt",Filter="Pairing code (*.txt)|*.txt",
                AddExtension=true,OverwritePrompt=true,RestoreDirectory=true};
            if(save.ShowDialog(this)!=DialogResult.OK || session?.PairingCode is not string code)return;
            try{
                if(Path.GetFullPath(save.FileName).StartsWith(folder.Text.TrimEnd('\\')+"\\",StringComparison.OrdinalIgnoreCase)){
                    history.Text="Save the code outside the shared folder.";return;
                }
                File.WriteAllText(save.FileName,code,new UTF8Encoding(false));
                history.Text="Code saved. Delete it after pairing.";
            }catch(Exception){history.Text="Unable to save. Choose a local folder.";}
        };
        adapters.SelectedIndexChanged+=(_,_)=>UpdateFields();
        modelOnly.CheckedChanged+=(_,_)=>UpdateFields();
        remember.CheckedChanged+=(_,_)=>UpdateFields();
        modelOnly.Checked=preferModel||preferLaptop||Trust.Saved;
        forget.Click+=async(_,_)=>{
            var current=Trust;
            if(MessageBox.Show(this,$"Stop sharing and forget this {Device}? It will need a new pairing code.","CLASP Link",MessageBoxButtons.YesNo,MessageBoxIcon.Question)!=DialogResult.Yes)return;
            await StopSession();
            try{current.Forget();history.Text="Remembered device removed.";}
            catch{history.Text="Could not remove the saved device.";}
            UpdateFields();
        };
        Shown+=(_,_)=>LoadAdapters();
        clock.Tick+=(_,_)=>Countdown();
        clock.Start();
        UpdateFields();
        ResumeLayout(true);
    }

    internal void PreferModel(bool preferLaptop=false){
        if(session!=null||starting||stopping||closing)return;
        if(preferLaptop)laptop.Checked=true;
        else phone.Checked=true;
        modelOnly.Checked=true;
    }

    private void LoadAdapters(){
        adapters.Items.Clear();
        try {
            foreach(var nic in NetworkInterface.GetAllNetworkInterfaces().Where(n=>n.OperationalStatus==OperationalStatus.Up))
                foreach(var entry in nic.GetIPProperties().UnicastAddresses.Where(u=>LinkServer.Private(u.Address)||
                        (Laptop&&LinkServer.Tailscale(nic,u.Address))))
                    adapters.Items.Add(new Adapter(entry.Address,$"{entry.Address}   /   {nic.Name}"));
        }catch(Exception e)when(e is NetworkInformationException or UnauthorizedAccessException or System.Security.SecurityException){}
        if(adapters.Items.Count==0)history.Text=Laptop?"Connect a private network or Tailscale, then refresh.":"Connect private Wi-Fi or USB tethering, then refresh.";
        else {
            if(adapters.Items.Count==1&&adapters.Items[0] is Adapter only&&!LinkServer.TailnetRange(only.Address))adapters.SelectedIndex=0;
            history.Text=$"Select the network shared with your {Device}.";
        }
        UpdateFields();
    }
    private void Countdown(){
        if(session==null||starting)return;
        int n=session.SecondsLeft;
        status.Text=session.Paired&&session.UntilStopped?"PAIRED  /  UNTIL STOPPED":
            session.Remembered&&!session.Paired?"SHARING  /  TRUSTED "+Device.ToUpperInvariant():
            (session.Paired?"PAIRED":"PAIRING")+"     "+$"{n/60:00}:{n%60:00}";
    }
    private void UpdateFields(){
        bool idle=session==null&&!starting&&!stopping;
        phone.Enabled=laptop.Enabled=idle;
        connectTitle.Text=Laptop?"04    CONNECT IN CLASP ON THE LAPTOP":"04    CONNECT IN CLASP MOBILE";
        connectHelp.Text=$"Transfer the code privately. Approve your {Device} here before the code expires.";
        remember.Text=$"Remember this {Device} while model sharing is enabled";
        forget.Text="Forget "+Device;
        scopeTitle.Text=modelOnly.Checked?"01    SHARE A MODEL":"01    SHARE A PROJECT";
        optionsTitle.Text=modelOnly.Checked?"03    MODEL ACCESS":"03    OPTIONAL TOOLS";
        git.Visible=node.Visible=codex.Visible=!modelOnly.Checked;
        modelHelp.Visible=modelOnly.Checked;
        modelHelp.Text=$"The model stays loaded while your {Device} is paired.";
        optionsHelp.Text=Laptop?"Select a private LAN or Tailscale adapter. Tool calls run on the laptop, never on this PC.":
            modelOnly.Checked?"Use Stop sharing or close Link to end access. The phone cannot load or switch models.":
            "Each tool asks before it runs and before sharing output. Tests run as your Windows user.";
        reload.Enabled=adapters.Enabled=idle;
        modelOnly.Visible=!Laptop;
        modelOnly.Enabled=idle&&!Laptop;
        remember.Visible=forget.Visible=modelOnly.Checked;
        folder.Visible=browse.Visible=!modelOnly.Checked;
        remember.Enabled=idle;
        forget.Enabled=!starting&&!stopping&&Trust.Saved;
        start.Text=modelOnly.Checked&&remember.Checked&&Trust.Saved?"Start sharing   →":"Start pairing   →";
        end.Text=modelOnly.Checked&&remember.Checked?"Stop sharing":"Stop and revoke";
        browse.Enabled=folder.Enabled=git.Enabled=node.Enabled=codex.Enabled=idle&&!modelOnly.Checked;
        scopeDetails.Text=modelOnly.Checked?"Load a model in Clasped first. No folders or PC tools will be shared.":
            "The phone can list, search and read text in this folder. Choose a trusted project.";
        start.Enabled=idle&&adapters.SelectedItem!=null&&(modelOnly.Checked||folder.Text.Length>0);
        end.Enabled=session!=null&&!starting;
        copy.Enabled=export.Enabled=session?.PairingCode!=null;
        pair.Text=session?.PairingCode??"";
        pair.PlaceholderText=session?.Paired==true?" Device connected. Use Stop to end access.":
            session?.Remembered==true?$" Sharing enabled. Use Reconnect on the {Device}.":" Start pairing to generate a one-time code.";
        if(idle)status.Text="OFFLINE";
        else Countdown();
    }
    private void OnUi(Action action) {
        try{if(IsHandleCreated&&!IsDisposed)BeginInvoke(action);}
        catch(InvalidOperationException){}
    }
    private async Task BeginSession(){
        if(starting||session!=null||adapters.SelectedItem is not Adapter net)return;
        starting=true;UpdateFields();
        history.Text="Preparing a temporary TLS certificate…";
        try{
            var share=modelOnly.Checked?null:new SharedFolder(folder.Text,git.Checked,node.Checked,codex.Checked);
            var model=modelOnly.Checked?await Inference.Current(CancellationToken.None):null;
            LinkServer? owner=null;
            owner=new LinkServer(net.Address,share,RequestApproval,
                text=>OnUi(()=>{if(session==owner)history.Text=text;}),
                active=>OnUi(async()=>{
                    if(session!=owner)return;
                    if(!active)await StopSession();
                    else UpdateFields();
                }),model,modelOnly.Checked&&remember.Checked?Trust:null,Laptop);
            session=owner;
            await owner.Start();
            history.Text="Waiting on "+net.Address+"  •  "+owner.Port;
        }catch(Exception ex){
            await StopSession();
            string msg=ex is UserError?ex.Message:"Could not start Link. Check the folder, network adapter and Windows permissions.";
            MessageBox.Show(this,msg,"CLASP Link",MessageBoxButtons.OK,MessageBoxIcon.Warning);
        }finally{
            starting=false;UpdateFields();
            if(closing)Close();
        }
    }
    private async Task StopSession(){
        if(session==null)return;
        var old=session;session=null;stopping=true;UpdateFields();
        try{await old.DisposeAsync();}
        finally{
            stopping=false;
            history.Text="Sharing stopped.";
            UpdateFields();
            if(closing&&!starting)Close();
        }
    }
    protected override void OnFormClosing(FormClosingEventArgs e){
        if(starting||stopping||session!=null){
            e.Cancel=true;closing=true;
            if(!starting&&!stopping)OnUi(async()=>await StopSession());
            return;
        }
        clock.Dispose();
        base.OnFormClosing(e);
    }

    private async Task<bool> RequestApproval(string title,string body,CancellationToken cancel){
        var answer=new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
        Form? dialog=null;
        using var reg=cancel.Register(()=>{
            answer.TrySetResult(false);
            OnUi(()=>{if(dialog!=null&&!dialog.IsDisposed)dialog.Close();});
        });
        OnUi(()=>{
            if(cancel.IsCancellationRequested||closing||session==null){answer.TrySetResult(false);return;}
            dialog=new Form{Text="CLASP Link   /   "+title,ClientSize=new Size(610,446),
                AutoScaleDimensions=new SizeF(96,96),AutoScaleMode=AutoScaleMode.Dpi,MinimumSize=new Size(420,340),
                StartPosition=FormStartPosition.CenterParent,BackColor=Ink,ForeColor=Paper,Font=Font};
            Place(dialog,new Label{Text=title,ForeColor=Lime,Font=new Font("Segoe UI",14,FontStyle.Bold)},21,15,560,34);
            var prompt=Place(dialog,Field(true),22,59,566,311);
            prompt.ScrollBars=ScrollBars.Vertical;
            prompt.Anchor=AnchorStyles.Top|AnchorStyles.Left|AnchorStyles.Bottom|AnchorStyles.Right;
            prompt.Text=body.ReplaceLineEndings();prompt.Select(0,0);
            var no=Key(dialog,"Deny",22,387,265);
            var yes=Key(dialog,title.StartsWith("Remember this ")?"Remember "+Device:"Allow once",323,387,265,true);
            no.Anchor=AnchorStyles.Bottom|AnchorStyles.Left;
            yes.Anchor=AnchorStyles.Bottom|AnchorStyles.Right;
            dialog.MinimumSize=dialog.Size;
            dialog.CancelButton=no;
            no.Click+=(_,_)=>dialog.Close();
            yes.Click+=(_,_)=>{answer.TrySetResult(true);dialog.Close();};
            dialog.FormClosed+=(_,_)=>answer.TrySetResult(false);
            dialog.Show(this);
            no.Focus();
        });
        return await answer.Task;
    }
}

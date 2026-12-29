package cn.aikanduanju.tv;

import android.graphics.drawable.GradientDrawable;
import android.util.TypedValue;
import android.view.*;
import android.widget.*;
import java.util.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.DetailCursor.*;
import static cn.aikanduanju.tv.Ui.*;
import static cn.aikanduanju.tv.ChannelShelf.time;

final class DetailView {
    enum Tool { PRIMARY, SEASON, RANGE, INTRO, RETRY, FAVORITE }
    final MainActivity a;
    final Ui ui;
    final Library.Show show;
    final DetailCursor cursor=new DetailCursor();
    final Runnable leave;
    FrameLayout root;
    private final LibraryView host;
    private final Map<String,Library.Show> recent;
    private final Map<Tool,TextView> tools=new LinkedHashMap<>();
    private Tool active=Tool.PRIMARY;
    private FrameLayout grid;
    private TextView summary, hint, pager;
    private TextView[] cells;
    private String description;
    private int primary;
    private Boolean favorite;
    private boolean saving;
    String focusEpisode="";
    boolean startAtFirst, chooseSeason;
    private static final int WARNING=0xffffbf8f;

    DetailView(LibraryView host,Library.Show show,Map<String,Library.Show> recent,Runnable leave){
        this.host=host;this.show=show;this.recent=recent;this.leave=leave;
        a=host.a;ui=host.ui;
    }

    void open(Library.Season target,boolean resume,boolean jump){
        boolean switching=cursor.data!=null;
        Runnable back=switching?()->render(false):leave;
        a.loading("正在加载分集…",back);
        Station station=a.station;
        int request=a.request();
        a.io.execute(()->{
            try{
                Library.Detail result=SeasonCatalog.load(station,host.account,show,target,host.localSeasons);
                a.runOnUiThread(()->{
                    if(!a.current(request)||a.station!=station||a.directory!=host.account)return;
                    if(result.localRow!=null&&host.account.sync)LocalPins.readSeason(host.all,target,result.localRow);
                    Library.VisitHistory.restore(target,host.localSeasons,recent);
                    result.apply(target,station.user.isEmpty());
                    if(target.online&&!result.partial)host.favorites.rememberTotal(target);
                    if(!result.related.isEmpty()){
                        Set<String> ids=new HashSet<>();
                        for(Library.Season item:show.seasons)ids.add(item.key());
                        for(Library.Season item:result.related)if(ids.add(item.key())){
                            item.apply(host.marks.get(item.key()));
                            Library.VisitHistory.restore(item,host.localSeasons,recent);
                            show.seasons.add(item);
                        }
                        Collections.sort(show.seasons,(l,r)->Integer.compare(l.number,r.number));
                    }
                    cursor.enter(target,result);
                    int next=resume?(startAtFirst?result.primary(target):result.continuation(target)):-1;
                    int selected=focusEpisode.isEmpty()?-1:result.index(focusEpisode);
                    focusEpisode="";
                    if(selected>=0)cursor.selected=selected;
                    // Resolving a direct play does not put a detail screen on the back stack.
                    if(next>=0)play(next,true,true);
                    else{
                        render(jump||resume);
                        if(chooseSeason&&show.seasons.size()>1)new DetailDialog(this).seasons();
                        chooseSeason=false;
                    }
                });
            }catch(Station.Denied expired){
                a.runOnUiThread(()->{if(a.current(request)&&a.station==station)a.denied(station);});
            }catch(Exception failure){
                a.runOnUiThread(()->{
                    if(!a.current(request)||a.station!=station)return;
                    String message=switching?"第 "+target.number+" 季加载失败，按返回键查看第 "+cursor.season.number+" 季。"
                        :"分集加载失败，请检查连接后重试。";
                    a.error(message,()->open(target,resume,jump),back);
                });
            }
        });
    }

    private void play(int index,boolean direct,boolean mainAction){
        cursor.selected=index;
        Station origin=a.station;
        Library.VisitHistory visit=new Library.VisitHistory(show);
        a.player=new TvPlayer(a,host.localSeasons,show,cursor.season,cursor.data,index,mainAction,(season,data,actual)->{
            if(a.station!=origin||a.directory!=host.account)return;
            visit.publish(host.localSeasons,recent);
            host.afterPlay();
            if(direct){leave.run();return;}
            cursor.enter(season,data);
            cursor.selected=actual;
            render(true);
        },host);
        a.player.open();
    }

    private String meta(){
        Library.Season s=cursor.season;
        Library.Detail data=cursor.data;
        String result=s.mature?"18+":"";
        if(s.seasonKnown)result+=(result.isEmpty()?"":"   ·   ")+"第 "+s.number+" 季";
        String count=EpisodePages.count(s,data);
        if(!count.isEmpty())result+=(result.isEmpty()?"":"   ·   ")+count;
        int saved=data.saved(s);
        if(saved>=0){
            Library.Episode ep=data.episodes.get(saved);
            result+=(result.isEmpty()?"":"   ·   ")+(ep.complete?"已看完":"上次看到")+ep.displayName()+(ep.complete?"":"    "+time(ep.position));
        }
        return result;
    }
    private String warning(){
        Library.Season s=cursor.season;
        Library.Detail data=cursor.data;
        if(data.retryable)return "部分分集暂时无法加载";
        if(data.episodes.isEmpty())return "";
        if(data.orderPending)return "请手动选集";
        if(!data.ambiguous.isEmpty())return "部分集号重复，请手动选集";
        int gap=cursor.grid.gap(cursor.selected);
        if(gap>0)return "第 "+gap+" 集暂缺";
        if(data.missingHistory(s))return "无法续看上次的分集，请重新选集";
        return "";
    }
    private void render(boolean jump){
        Library.Season s=cursor.season;
        Library.Detail data=cursor.data;
        root=a.screen(leave);
        int oldFocus=root.getDescendantFocusability();
        root.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        tools.clear();
        if(!s.wide.isEmpty()||!s.poster.isEmpty()){
            ImageView art=ui.put(root,new ImageView(a),296,0,664,326);
            a.posters.art(art,a.station,s,true);
            ui.put(root,new View(a),295,0,665,327).setBackground(new GradientDrawable(
                GradientDrawable.Orientation.LEFT_RIGHT,new int[]{BG,0xee101217,0xdb101217,0xb7101217,0x42101217,0x10101217}));
            ui.put(root,new View(a),295,0,665,327).setBackground(new GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,new int[]{0x00101217,0x20101217,0xa0101217,BG}));
        }
        String platform=host.account.sources.get(s.source);
        String label=s.online?(platform==null?"在线观看":platform):"本地片库"+(platform==null?"":" · "+platform);
        LinkedHashSet<String> topics=new LinkedHashSet<>();
        if(!s.kind.isEmpty())topics.add(s.kind);
        for(String tag:s.tags)if(topics.size()<3)topics.add(tag);
        String subject=topics.isEmpty()?"":"    /    "+android.text.TextUtils.join(" · ",topics);
        TextView crumb=ui.label(root,label+"    /    剧目详情"+subject,52,28,640,26,15,MUTED,false);
        crumb.setOnClickListener(v->leave.run());
        crumb.setFocusable(false);
        String name=show.titleFor(s);
        TextView title=ui.heroTitle(root,name,51,54,570,68,36);
        if(s.pinnedAt>0)title.setTextColor(PINNED);
        ui.label(root,meta(),52,124,650,28,16,INK,true);
        description=data.desc.isEmpty()?s.description:data.desc;
        summary=ui.label(root,"",52,155,514,28,15,MUTED,false);
        hint=ui.label(root,"",52,484,856,28,14,MUTED,false);
        // The six-action row ends at x=743. Reserve a separate area for page numbers.
        boolean compact=data.retryable&&cursor.pages()>1;
        pager=ui.label(root,"",764,196,144,38,15,0xffe0e2eb,false);
        pager.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);

        primary=data.primary(s);
        boolean empty=data.episodes.isEmpty();
        String action=empty?"返回":"选择分集";
        if(primary>=0){
            Library.Episode ep=data.episodes.get(primary);
            action=data.saved(s)<0&&ep.number==1?"立即播放":
                (ep.resume()>0&&!data.fromStart(s,primary)?"继续":"播放")+ep.displayName();
        }
        int x=tool(Tool.PRIMARY,action,52,166,()->{
            if(empty)leave.run();
            else if(primary>=0)play(primary,false,true);
            else focusCell();
        });
        if(show.seasons.size()>1)x=tool(Tool.SEASON,"第 "+s.number+" 季  ▾",x,compact?106:120,()->new DetailDialog(this).seasons());
        if(cursor.pages()>1)x=tool(Tool.RANGE,"范围  ▾",x,compact?90:112,()->new DetailDialog(this).ranges());
        boolean clipped=description.contains("\n")||summary.getPaint().measureText(description)>ui.u(514)
            ||title.getPaint().measureText(name)>ui.u(570);
        if(!description.isEmpty()&&(clipped||empty||!warning().isEmpty()))
            x=tool(Tool.INTRO,"简介",x,compact?70:96,()->new DetailDialog(this).synopsis(description));
        if(data.retryable)x=tool(Tool.RETRY,"重试",x,compact?80:96,()->open(s,false,true));
        if(a.station.television&&FavoriteCatalog.supported(host.account,s)){
            tool(Tool.FAVORITE,"请稍候…",x,compact?108:130,this::changeFavorite);
            readFavorite();
        }

        if(!tools.containsKey(active))active=Tool.PRIMARY;
        grid=ui.put(root,new FrameLayout(a),52,254,856,222);
        drawPage();
        if(empty){
            ui.label(grid,show.seasons.size()>1?"本季暂无分集，可切换至其他季":"暂无可播分集",
                0,43,856,50,19,MUTED,false).setGravity(Gravity.CENTER);
        }
        root.setDescendantFocusability(oldFocus);
        if(jump&&!empty)focusCell();else refocus();
    }

    // The toolbar flows in display order, including the empty-season case.
    private int tool(Tool id,String label,int x,int width,Runnable run){
        int slot=tools.size();
        TextView v=ui.button(root,label,x,196,width,38,false,()->{active=id;run.run();});
        tools.put(id,v);
        v.setTextSize(TypedValue.COMPLEX_UNIT_PX,ui.u(16));
        View.OnFocusChangeListener style=(view,f)->{
            v.setBackground(ui.box(f?INK:0x23ffffff,0,19));
            v.setTextColor(f?BG:INK);
            if(f){active=id;message(false);}
        };
        v.setOnFocusChangeListener(style);
        style.onFocusChange(v,false);
        remoteKeys(v,(view,key,event)->{
            if(event.getAction()!=ACTION_DOWN)return false;
            switch(key){
                case KEYCODE_DPAD_UP:return true;
                case KEYCODE_DPAD_DOWN:focusCell();return true;
                case KEYCODE_DPAD_LEFT:case KEYCODE_DPAD_RIGHT:
                    int next=Remote.move(slot,key==KEYCODE_DPAD_LEFT?-1:1,tools.size());
                    activate(new ArrayList<>(tools.values()).get(next));return true;
                case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:flip(key);return true;
                default:return false;
            }
        });
        return x+11+width;
    }
    static void activate(View v){
        if(v.isInTouchMode())v.requestFocusFromTouch();else focus(v);
    }
    void refocus(){activate(tools.get(active));}

    private void readFavorite(){
        saving=true;favorite=null;
        Library.Season season=cursor.season;
        host.favorites.request(null,false,(items,ok)->{
            if(ok){
                favorite=false;
                for(Library.Show row:items)if(season.key().equals(row.key)){favorite=true;break;}
            }
            favoriteLabel();
        });
    }
    private void changeFavorite(){
        if(saving)return;
        TextView button=tools.get(Tool.FAVORITE);
        if(favorite==null){button.setText("请稍候…");readFavorite();return;}
        boolean next=!favorite;
        saving=true;
        button.setText(next?"收藏中…":"取消中…");
        host.favorites.request(cursor.season,next,(items,ok)->{
            favorite=ok?next:null;
            favoriteLabel();
        });
    }
    private void favoriteLabel(){
        saving=false;
        TextView button=tools.get(Tool.FAVORITE);
        button.setText(favorite==null?"重试收藏":favorite?"★  已收藏":"☆  收藏");
        if(button.hasFocus())message(false);
    }

    private void message(boolean onGrid){
        Library.Detail data=cursor.data;
        String alert=warning();
        summary.setText(alert.isEmpty()?description:alert);
        summary.setTextColor(alert.isEmpty()?MUTED:WARNING);
        String text="";
        if(!data.episodes.isEmpty()){
            Library.Episode ep=data.episodes.get(cursor.selected);
            String play=ep.complete?"重播":ep.position>0?"续看 "+time(ep.position):"播放";
            String line=onGrid?ep.displayName()+"   ·   确定"+play:primary<0?"按下键或确定键选集":"下键选集   ·   确定播放";
            if(!onGrid&&active!=Tool.PRIMARY)line="确定打开"+(active==Tool.SEASON?"分季":active==Tool.RANGE?"范围":"简介")+"   ·   下键选集";
            text=line+(cursor.pages()>1?"   ·   翻页键切页":"");
        }
        if(!onGrid&&active==Tool.RETRY)text="确定重新加载分集";
        if(!onGrid&&active==Tool.FAVORITE){
            text=saving?"":favorite==null?"确定重试":favorite?"确定取消收藏":"确定收藏本季";
        }
        hint.setText(text);
        hint.setTextColor(MUTED);
    }

    private void drawPage(){
        // Detaching a focused cell can cause Android to select the first button.
        // Block that automatic search until the new page has all of its targets.
        int oldFocus=root.getDescendantFocusability();
        root.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        grid.removeAllViews();
        EpisodePages.Grid entries=cursor.grid;
        int page=cursor.page(),start=entries.first(page);
        int size=Math.min(PAGE,entries.size()-start);
        int saved=cursor.data.saved(cursor.season);
        pager.setText(cursor.pages()>1?"第 "+(page+1)+" / "+cursor.pages()+" 页":"");
        cells=new TextView[size];
        for(int i=0;i<size;i++){
            int slot=start+i,index=entries.index(slot);
            int x=i%COLUMNS*144,y=i/COLUMNS*46;
            if(index<0){
                TextView gap=ui.label(grid,entries.missing(slot),x,y,135,37,14,MUTED,false);
                gap.setGravity(Gravity.CENTER);
                gap.setBackground(ui.box(0x09ffffff,0,5));
                gap.setContentDescription(entries.name(slot)+" 暂缺");
                gap.setEnabled(false);
                gap.setFocusable(false);
                continue;
            }
            Library.Episode ep=cursor.data.episodes.get(index);
            boolean partial=ep.resume()>0;
            String prefix=ep.complete?"✓  ":partial&&index==saved?"续看  ":"";
            TextView cell=ui.button(grid,prefix+(ep.number==0?"长视频":ep.number),x,y,135,37,false,()->play(index,false,false));
            cell.setTextSize(TypedValue.COMPLEX_UNIT_PX,ui.u(16));
            cell.setContentDescription(ep.displayName()+(ep.complete?" 已看完":
                partial?(index==saved?" 续看 ":" 看到 ")+time(ep.position):""));
            if(partial&&ep.durationMs>=ep.position){
                int width=Math.max(2,(int)Math.round(133.0*ep.position/ep.durationMs));
                ui.put(grid,new View(a),x+(135-width)/2,y+33,width,2).setBackground(ui.box(ACCENT,0,1));
            }
            View.OnFocusChangeListener style=(view,f)->{
                cell.setBackground(ui.box(f?INK:0x13ffffff,0,5));
                cell.setTextColor(f?BG:partial?ACCENT:INK);
                if(f){cursor.selected=index;message(true);}
            };
            cell.setOnFocusChangeListener(style);
            style.onFocusChange(cell,false);
            remoteKeys(cell,(v,key,event)->event.getAction()==ACTION_DOWN&&moveCell(index,key));
            cells[i]=cell;
        }
        root.setDescendantFocusability(oldFocus);
        message(false);
    }
    private boolean moveCell(int index,int key){
        int direction;
        switch(key){
            case KEYCODE_DPAD_LEFT:direction=-1;break;
            case KEYCODE_DPAD_RIGHT:direction=1;break;
            case KEYCODE_DPAD_UP:
                if(cursor.grid.top(index,COLUMNS)){refocus();return true;}
                direction=-1;break;
            case KEYCODE_DPAD_DOWN:direction=1;break;
            case KEYCODE_PAGE_UP:case KEYCODE_PAGE_DOWN:flip(key);return true;
            default:return false;
        }
        int previous=cursor.page();
        cursor.step(direction,key==KEYCODE_DPAD_LEFT||key==KEYCODE_DPAD_RIGHT,false);
        if(cursor.page()!=previous)drawPage();
        focusCell();
        return true;
    }
    private void flip(int key){
        if(cursor.pages()<=1)return;
        int previous=cursor.page();
        cursor.step(key==KEYCODE_PAGE_UP?-1:1,false,true);
        if(cursor.page()!=previous)drawPage();
        focusCell();
    }
    private void focusCell(){
        if(cells.length>0)activate(cells[cursor.offset()]);
    }
    void choose(int page){
        int previous=cursor.page();
        cursor.choose(page);
        if(cursor.page()!=previous)drawPage();
        focusCell();
    }
    void choose(Library.Season target){
        if(target!=cursor.season)open(target,false,true);
        else if(cells.length>0)focusCell();
        else refocus();
    }
}

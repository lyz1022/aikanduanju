package cn.aikanduanju.tv;

import android.graphics.drawable.GradientDrawable;
import android.view.*;
import android.widget.*;
import android.text.Layout;
import android.text.TextUtils;
import java.util.*;
import static cn.aikanduanju.tv.Ui.*;
import static android.view.KeyEvent.*;

import cn.aikanduanju.tv.OnlineCatalog.CategoryTab;
import cn.aikanduanju.tv.OnlineCatalog.Field;
import cn.aikanduanju.tv.OnlineCatalog.Section;
import cn.aikanduanju.tv.OnlineCatalog.Shortcut;
import cn.aikanduanju.tv.OnlineLists.PosterRow;

// 目录来自该平台的 home 响应。各入口分页独立，只在请求成功时提交页码与筛选。
final class OnlineShelf {
    private static final int SIDE=8, HOME=0, RANK=1, CATEGORY=2;
    private static final int L=KEYCODE_DPAD_LEFT,R=KEYCODE_DPAD_RIGHT,U=KEYCODE_DPAD_UP,D=KEYCODE_DPAD_DOWN;
    private static final int X=215,W=697;
    private static final class Feed {
        final int tab;
        final Section section;
        final Map<String,String> filters;
        Directory.Page data;
        final OnlineLists.Chart chart;
        OnlineLists.Bookmark restore;
        int page=1,cursor,hero;
        String last="";
        Feed(int tab,Section section,Map<String,String> filters){
            this.tab=tab;this.section=section;
            chart=tab==RANK?new OnlineLists.Chart():null;
            this.filters=Collections.unmodifiableMap(new LinkedHashMap<>(filters));
        }
        boolean matches(Section section,Map<String,String> filters){
            return this.section==section&&this.filters.equals(filters);
        }
        void commit(Directory.Page result,int number,boolean end){
            data=result;page=number;hero=0;last="";
            cursor=end?Math.max(0,result.rows.size()-1):0;
            if(chart!=null)chart.accept(number,result);
            if(restore!=null&&restore.page==number)cursor=restore.resolve(result.rows);
            restore=null;
        }
    }
    private final class State {
        final Feed home=new Feed(HOME,null,Collections.emptyMap());
        final PosterRow posters=new PosterRow();
        final Map<Integer,OnlineAnchor> pages=new HashMap<>();
        OnlineCatalog menu;
        Directory.Page directory,first,preview;
        OnlineLists.Lineup lineup;
        List<Library.Show> recommended=Collections.emptyList();
        boolean checkedPreview;
        int previewToken=-1;
        int group=-1;
        void compose(){
            if(home.data!=null)lineup=new OnlineLists.Lineup(recommended,home.page==1?preview:null,host.visibleLocal());
            if(lineup!=null&&home.cursor>=lineup.cards.size())home.cursor=0;
        }
        Feed active=home,rank,category,previous;
        String origin="";
        void select(Feed next){
            if(next!=active&&next.tab==CATEGORY&&active.tab==CATEGORY&&active.data!=null&&!active.data.rows.isEmpty())previous=active;
            if(next.tab!=CATEGORY||active.tab!=CATEGORY)previous=null;
            group=-1;
            if(next.tab==CATEGORY)category=next;
            if(next.tab==RANK)rank=next;
            active=next;
        }
    }
    private static final class Request {
        final Feed feed;
        final int page;
        final boolean end;
        final String restore;
        boolean enter;
        Request(Feed feed,int page,boolean end,boolean enter,String restore){
            this.feed=feed;this.page=page;this.end=end;this.enter=enter;this.restore=restore;
        }
    }
    private final OnlineLists.RankPositions rankPositions=new OnlineLists.RankPositions();
    private final LibraryView host;
    private final MainActivity a;
    private final Ui ui;
    private final List<String> sources;
    private final Map<String,State> states=new HashMap<>();
    private final Map<String,View> views=new LinkedHashMap<>();
    private FrameLayout body,visual;
    private ImageView artwork;
    private TextView visualTitle,visualMeta,visualAction;
    private State state;
    private Request pending,retry;
    private int sourceIndex,side,serial;
    private volatile Station read,chartRead;
    private String selected="";
    private boolean refreshing,refreshError;
    private String at="side";
    private Runnable preview;
    private TagPicker picker;
    private Section editing;
    private String filterOrigin;
    private int draftPage;
    private final Map<String,String> draft=new LinkedHashMap<>();

    OnlineShelf(LibraryView host){
        this.host=host;a=host.a;ui=host.ui;
        sources=new ArrayList<>();
        for(String id:host.account.sources.keySet())if(SearchSession.provider(host.account,id))sources.add(id);
        state=remember();
    }
    private State remember(){
        if(!states.containsKey(source()))states.put(source(),new State());
        return states.get(source());
    }
    String source(){return sources.isEmpty()?"":sources.get(sourceIndex);}
    String selectedSource(){return selected;}
    String refreshLabel(){
        if(sources.isEmpty())return "刷新";
        return refreshing?"更新中":OnlineCatalog.refreshLabel(name(),refreshError);
    }
    private String name(){return host.account.sources.get(source());}
    private static int clamp(int index,int count){return Math.max(0,Math.min(count-1,index));}
    private static String digits(int n){return n<10?"0"+n:String.valueOf(n);}
    private static String meta(Library.Show show){
        Library.Season s=show.latest();
        Set<String> labels=new LinkedHashSet<>();
        String season=OnlineLists.season(s);
        if(!season.isEmpty())labels.add(season);
        if(!s.kind.isEmpty())labels.add(s.kind);
        if(!s.tags.isEmpty())labels.add(s.tags.get(0));
        if(s.total>0)labels.add(s.total+" 集");
        return TextUtils.join("  ·  ",labels);
    }
    private void cancelPreview(){if(preview!=null)a.main.removeCallbacks(preview);preview=null;}
    private Feed feed(){return state.active;}
    private OnlineCatalog menu(){return state.menu;}
    private List<Library.Show> rows(){
        if(feed().data==null)return Collections.emptyList();
        if(feed().tab==RANK)return feed().chart.rows(feed().data);
        if(feed().tab==HOME&&state.lineup!=null)return state.lineup.cards;
        return feed().data.rows;
    }
    List<Library.Show> recommendations(){
        List<Library.Show> out=new ArrayList<>();
        Set<String> seen=new HashSet<>();
        List<String> order=new ArrayList<>(sources);
        if(order.remove(source()))order.add(0,source());
        for(String id:order){
            State current=states.get(id);
            if(current==null||current.first==null||!host.account.online(id))continue;
            for(Library.Show show:current.first.rows)if(seen.add(show.key))out.add(show);
        }
        return out;
    }
    // null identifies a cache miss. An empty list means no usable chart for this scope.
    List<Library.Show> popular(String source){
        if(host.account.adult||host.account.localAdult||!host.account.online(source))return Collections.emptyList();
        State cached=states.get(source);
        if(cached==null||cached.menu==null)return null;
        if(cached.menu.ranks.isEmpty())return Collections.emptyList();
        return cached.preview==null?null:OnlineLists.popular(source,cached.preview);
    }
    private boolean ranked(){return menu()!=null&&!menu().ranks.isEmpty();}
    private boolean classified(){return menu()!=null&&!menu().categories.isEmpty();}
    private boolean browse(){return menu()!=null&&menu().browsable(state.directory);}
    private String tabId(){return "t"+feed().tab;}
    private boolean filtered(){return feed().tab==RANK&&feed().chart.filtered();}
    private boolean more(){return !filtered()&&feed().data!=null&&feed().data.hasMore&&feed().page<500;}
    private String catalogName(){
        if(!classified())return "片单";
        Field field=menu().featuredField();
        return menu().groups.contains("genre")||field!=null&&"topic".equals(field.key)?"题材":"分类";
    }
    private String landing(){
        if(pending!=null)return "t"+pending.feed.tab;
        if(retry!=null)return "retry";
        if(rows().isEmpty())return feed().tab==HOME?"retrySearch":feed().tab==CATEGORY?"undo":"modify";
        if(feed().tab==RANK)return "r"+feed().cursor;
        if(feed().tab==CATEGORY)return "g"+feed().cursor;
        return feed().cursor>0?"c"+feed().cursor:"hero";
    }
    private void resetOverlay(){
        if(picker!=null){picker.dismiss();picker=null;}
        editing=null;host.blockHeader(false);
    }
    void cancel(){
        cancelPreview();serial++;pending=null;
        cancelReads();refreshing=false;
    }
    private void cancelReads(){
        if(read!=null)read.cancel();
        if(chartRead!=null)chartRead.cancel();
        read=chartRead=null;
    }
    void draw(FrameLayout root,boolean enter){
        cancel();resetOverlay();
        body=ui.put(root,new FrameLayout(a),0,0,960,540);
        body.setClipChildren(false);
        host.backAction(this::back);
        if(feed()==state.home&&feed().data!=null){
            OnlineAnchor saved=anchor();
            state.recommended=host.recommendations(feed().data.rows);
            state.compose();restore(saved);
        }
        paint(enter);
        if(enter&&!body.hasFocus())go(at);
    }
    // Switching channels enters the platform rail. Detail and search returns reuse their card.
    void startAtPlatform(){
        cancelPreview();side=sourceIndex;at="side";
    }
    void enter(){
        side=sourceIndex;
        if(!sources.isEmpty()&&!views.containsKey("s"+side))redraw("side");
        else go("side");
    }
    void refresh(){
        if(sources.isEmpty()||refreshing||editing!=null||picker!=null)return;
        if(feed().data==null){
            cancel();retry=null;refreshError=false;
            load(feed(),1,false,false);return;
        }
        boolean covered=pending!=null||retry!=null;
        cancel();retry=null;refreshError=false;refreshing=true;
        if(covered)paint(body.hasFocus());
        host.refreshLabel();
        request(new Request(feed(),feed().page,false,false,at));
    }
    void refreshFailed(){
        refreshing=false;refreshError=true;
        host.refreshLabel();
        Toast.makeText(a,"暂时无法更新，请稍后重试",Toast.LENGTH_SHORT).show();
    }
    private OnlineAnchor anchor(){
        return new OnlineAnchor(feed().last,feed().cursor,rows(),feed()==state.home?state.lineup:null);
    }
    private void restore(OnlineAnchor saved){
        Feed target=feed();
        String slot;
        if(rows().isEmpty()){target.cursor=0;slot=landing();}
        else if(target==state.home){
            slot=saved.home(state.lineup);
            target.cursor=slot.startsWith("c")?Integer.parseInt(slot.substring(1)):0;
            target.hero=target.cursor;
        }else{
            target.cursor=saved.position(rows());
            slot=landing();
        }
        if(target.last.isEmpty()||target.last.matches("hero|[pgrc][0-9]+"))target.last=slot;
        if(at.matches("hero|[pgrc][0-9]+"))at=slot;
    }
    private void load(Feed target,int number,boolean enter,boolean end){
        if(number<1||number>500||pending!=null)return;
        if(refreshing){cancel();host.refreshLabel();}
        request(new Request(target,number,end,enter,at));
    }
    private void mark(Directory.Page page){
        for(Library.Show show:page.rows)host.project(show);
    }
    private void request(Request task){
        resetOverlay();cancelReads();
        boolean updating=refreshing;
        if(!updating){pending=task;retry=null;}
        String id=source();
        Station station=a.station,client=station.browse(10000);
        read=client;
        OnlineCatalog catalog=menu();
        int screen=a.request(),token=++serial;
        if(task.enter)at="t"+task.feed.tab;
        if(!updating)paint(body.hasFocus()||task.enter&&body.isInTouchMode());
        a.io.execute(()->{
            try{
                if(read!=client)return;
                Directory.Page response;
                Feed target=task.feed;
                if(catalog==null)response=host.account.page(client,id,"",1);
                else if(target.section!=null)
                    response=host.account.category(client,catalog,target.section,target.filters,task.page);
                else if(target.tab==HOME&&catalog.supportsRecommend)
                    response=host.account.recommend(client,catalog,task.page);
                else response=host.account.page(client,id,"",task.page);
                a.runOnUiThread(()->{
                    if(!a.current(screen)||serial!=token||a.station!=station||a.directory!=host.account||!source().equals(id))return;
                    read=null;
                    boolean inside=body.hasFocus();
                    if(updating){
                        refreshing=refreshError=false;host.refreshLabel();
                        if(feed()!=target||editing!=null||picker!=null)return;
                    }
                    OnlineAnchor saved=updating?anchor():target==state.home?state.pages.get(task.page):null;
                    String tag=updating&&filtered()?target.chart.tag:"";
                    int unfiltered=tag.isEmpty()?0:target.chart.unfiltered;
                    pending=null;mark(response);
                    if(catalog==null){
                        state.menu=response.menu;state.directory=response;
                        if(menu().supportsRecommend){request(task);return;}
                    }
                    if(target.section==null&&task.page==1&&(target.tab==CATEGORY||!menu().supportsRecommend))
                        state.directory=response;
                    String previous=target.last;
                    if(!updating)state.select(target);
                    target.commit(response,task.page,task.end);
                    if(updating)target.last=previous;
                    if(target.tab==HOME){
                        if(!updating)state.posters.reset();
                        if(task.page==1)state.first=response;
                        state.recommended=host.recommendations(response.rows);
                        if(updating)state.checkedPreview=false;
                        state.compose();
                        if(task.end)target.cursor=clamp(Integer.MAX_VALUE,rows().size());
                    }else if(target.tab==RANK){
                        if(task.page==1&&target.filters.isEmpty()&&target.section==menu().ranks.get(0)){
                            state.preview=response;state.checkedPreview=true;state.compose();
                        }
                        if(!tag.isEmpty())target.cursor=target.chart.choose(tag,clamp(unfiltered,response.rows.size()));
                    }
                    if(saved!=null)restore(saved);
                    if(target.tab==RANK)rememberRank();
                    if(inside&&task.enter){
                        if(target==state.home&&saved!=null)at=target.last;
                        else at=target.tab==CATEGORY&&"t2".equals(task.restore)&&!rows().isEmpty()?groupKey():landing();
                    }
                    paint(inside);
                });
            }catch(Exception error){
                a.runOnUiThread(()->{
                    if(!a.current(screen)||serial!=token||a.station!=station||a.directory!=host.account||!source().equals(id))return;
                    read=null;pending=null;
                    if(error instanceof Station.Denied){a.denied(station);return;}
                    if(updating){refreshFailed();return;}
                    retry=task;
                    boolean inside=body.hasFocus();
                    if(inside&&task.enter)at="retry";
                    paint(inside);
                });
            }
        });
    }

    // The optional chart never blocks the recommendation feed. Late results cannot replace
    // a different source, a modal, or a newer selection.
    private void chartPreview(){
        if(refreshing||!ranked()||state.checkedPreview||state.previewToken==serial||feed().page!=1)return;
        int screen=a.request(),token=serial;
        state.previewToken=token;
        Station station=a.station,client=station.browse(5000);
        chartRead=client;
        OnlineCatalog catalog=menu();
        Section section=catalog.ranks.get(0);
        a.io.execute(()->{
            try{
                if(chartRead!=client)return;
                Directory.Page chart=host.account.category(client,catalog,section,Collections.emptyMap(),1);
                a.runOnUiThread(()->{
                    if(!a.current(screen)||serial!=token||station!=a.station||a.directory!=host.account||catalog!=menu())return;
                    chartRead=null;state.checkedPreview=true;mark(chart);state.preview=chart;
                    if(picker!=null||editing!=null||feed().tab!=HOME){state.compose();return;}
                    boolean inside=body.hasFocus();
                    OnlineAnchor saved=anchor();
                    state.compose();restore(saved);
                    paint(inside);
                });
            }catch(Station.Denied denied){
                a.runOnUiThread(()->{if(a.current(screen)&&serial==token&&station==a.station&&a.directory==host.account)a.denied(station);});
            }catch(Exception unavailable){
                // The regular chart entry remains available for an explicit retry.
            }
        });
    }
    private void turn(int direction){turn(direction,false);}
    private void turn(int direction,boolean crossing){
        if(pending!=null||retry!=null||filtered())return;
        if(direction>0&&!more()||direction<0&&feed().page<=1)return;
        int page=feed().page+direction;
        boolean rank=feed().tab==RANK;
        if(feed()==state.home)state.pages.put(feed().page,anchor());
        if(rank)feed().restore=rankPages(feed()).destination(page,crossing);
        load(feed(),page,true,direction<0&&(!rank||crossing));
    }
    private void switchTo(int n,boolean content){
        cancelPreview();side=n;
        selected=sources.get(n);
        if(n!=sourceIndex){
            a.menuChanged();
            cancel();retry=null;resetOverlay();
            sourceIndex=n;state=remember();
            refreshError=false;host.refreshLabel();
            at=content?feed().last:"side";
            if(feed().data==null){load(feed(),1,content,false);return;}
            paint(true);
        }else if(!content){
            if(pending==null&&retry==null&&feed().data==null)load(feed(),1,false,false);
        }else{
            if(pending!=null){pending.enter=true;go(landing());}
            else if(retry!=null)go("retry");
            else if(feed().data==null)load(feed(),1,true,false);
            else go(feed().last);
        }
    }
    private void go(String id){
        cancelPreview();
        if(id.equals("top")){host.top();return;}
        if(id.equals("side")){
            id="s"+side;
            if(pending!=null)pending.enter=false;
        }
        View target=views.get(id);
        if(target==null)target=views.get(landing());
        if(target==null)target=views.get("s"+side);
        if(target==null)target=views.get("search");
        if(target==null&&!views.isEmpty())target=views.values().iterator().next();
        focus(target);
    }
    private void redraw(String target){at=target;paint(true);}
    private void back(){
        cancelPreview();
        if(picker!=null){picker.back();return;}
        if(editing!=null){closeFilters();return;}
        if(at.matches("s[0-9]+")||sources.isEmpty()){host.top();return;}
        Request task=pending==null?retry:pending;
        if(task!=null){
            if(feed().data==null){go("side");return;}
            cancel();retry=null;redraw(task.restore);return;
        }
        if(filtered()){filterChart("");return;}
        if(feed().tab==CATEGORY){
            if(rows().isEmpty()){undo();return;}
            if(state.group>=0&&state.group!=activeGroup()){state.group=-1;redraw(groupKey());return;}
        }
        if(feed().tab!=HOME&&!state.origin.isEmpty()){
            String target=state.origin;state.origin="";state.select(state.home);redraw(target);return;
        }
        side=sourceIndex;go("side");
    }
    private interface Arrow { void move(int key); }
    private static boolean direction(int k){return k>=KEYCODE_DPAD_UP&&k<=KEYCODE_DPAD_RIGHT;}
    private void wire(View view,String id,Runnable click,Arrow arrow){
        views.put(id,view);
        view.setFocusable(true);
        view.setOnClickListener(v->{at=id;click.run();});
        remoteKeys(view,(v,k,e)->{
            if(v instanceof ViewGroup&&!v.isLaidOut()&&(k==KEYCODE_DPAD_CENTER||k==KEYCODE_ENTER||k==KEYCODE_NUMPAD_ENTER))
                return e.getAction()==ACTION_DOWN?v.onKeyDown(k,e):v.onKeyUp(k,e);
            if(!direction(k)&&k!=KEYCODE_PAGE_UP&&k!=KEYCODE_PAGE_DOWN)return false;
            if(e.getAction()==KeyEvent.ACTION_DOWN){
                if(direction(k))arrow.move(k);
                else if(editing!=null)moveDraftPage(k==KEYCODE_PAGE_UP?-1:1);
                else if(id.matches("s[0-9]+"))moveSide(k==KEYCODE_PAGE_UP?-SIDE:SIDE);
                else turn(k==KEYCODE_PAGE_UP?-1:1);
            }
            return true;
        });
        View.OnFocusChangeListener style=view.getOnFocusChangeListener();
        view.setOnFocusChangeListener((v,f)->{
            if(style!=null)style.onFocusChange(v,f);
            if(!f)return;
            at=id;
            if(editing==null&&id.matches("hero|[pgrcq][0-9]+|chart|advanced|rankFilter|tag[0-9]+|group[0-9]+"))feed().last=id;
        });
    }
    private void edges(int k,String l,String r,String up,String down){
        String next=k==L?l:k==R?r:k==U?up:down;
        if(next!=null)go(next);
    }
    private TextView pill(String key,String title,int x,int y,int w,int h,boolean selected,Runnable click,Arrow arrow){
        TextView b=ui.button(body,title,x,y,w,h,false,click);
        RemoteSounds.menuItem(b);
        b.setSelected(selected);
        View.OnFocusChangeListener style=(v,f)->ui.pill(b,f,selected,INK,h/2);
        b.setOnFocusChangeListener(style);style.onFocusChange(b,false);
        wire(b,key,click,arrow);return b;
    }
    private void line(int x,int y,int w,int h){ui.put(body,new View(a),x,y,w,h).setBackgroundColor(0x22ffffff);}
    private void wrap(TextView title){
        title.setMaxLines(2);
        if(android.os.Build.VERSION.SDK_INT>=29)
            title.setBreakStrategy(android.graphics.text.LineBreaker.BREAK_STRATEGY_BALANCED);
        title.setHyphenationFrequency(Layout.HYPHENATION_FREQUENCY_NONE);
    }
    private void fitName(TextView title,int width,int size){
        if(title.getPaint().measureText(title.getText().toString())<=ui.u(width))return;
        title.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(size));
        wrap(title);
    }
    private void image(FrameLayout box,String path,int x,int y,int w,int h){
        if(path==null||!Directory.imagePath(path))return;
        ImageView v=ui.put(box,new ImageView(a),x,y,w,h);
        v.setBackground(ui.box(0x3018202a,0,5));v.setClipToOutline(true);
        a.posters.bind(v,a.station,path);
    }
    private void paint(boolean enter){
        cancelPreview();
        host.blockHeader(editing!=null);
        a.posters.clearRequests();
        body.setDescendantFocusability(ViewGroup.FOCUS_BLOCK_DESCENDANTS);
        body.removeAllViews();views.clear();visual=null;artwork=null;
        if(sources.isEmpty()){
            ui.emptyArt(body,cn.aikanduanju.tv.R.drawable.empty_screen);
            ui.label(body,"暂无可用平台",52,204,480,56,34,INK,true);
            pill("topMenu","返回顶部",52,288,153,43,true,host::top,k->{if(k==U)host.top();});
        }else{
            sidebar();header();
            if(pending!=null||retry!=null||feed().data==null)message();
            else if(feed().tab==RANK)ranking();
            else if(feed().tab==CATEGORY)genres();
            else if(rows().isEmpty())message();
            else recommend();
            if(editing!=null)compound();
        }
        body.setDescendantFocusability(ViewGroup.FOCUS_AFTER_DESCENDANTS);
        if(enter)go(at);
    }
    private void sidebar(){
        line(194,93,1,412);
        ui.label(body,"平台",49,91,80,30,16,MUTED,false);
        int start=side/SIDE*SIDE;
        if(sources.size()>SIDE)ui.label(body,(start+1)+"–"+Math.min(start+SIDE,sources.size())+" / "+sources.size(),101,91,84,30,14,MUTED,false).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        for(int i=start;i<Math.min(start+SIDE,sources.size());i++){
            int n=i,y=132+(i-start)*46;boolean current=n==sourceIndex;
            TextView b=pill("s"+i,host.account.sources.get(sources.get(i)),48,y,138,39,current,()->switchTo(n,true),k->{
                if(k==L)return;
                if(k==R)switchTo(n,true);
                else if(k==U&&n==0){cancelPreview();host.top();}
                else moveSide(k==U?-1:1);
            });
            b.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);b.setPadding(ui.u(12),0,ui.u(11),0);
            fitName(b,115,14);
            View.OnFocusChangeListener base=b.getOnFocusChangeListener();
            View.OnFocusChangeListener style=(v,f)->{
                base.onFocusChange(v,f);
                b.setBackground(ui.box(f?INK:0,0,8));
                b.setTextColor(f?BG:current?ACCENT:MUTED);
                if(!f||n==sourceIndex&&(pending!=null||retry!=null||feed().data!=null))return;
                cancelPreview();
                int token=serial;
                a.main.postDelayed(preview=()->{if(token==serial&&v.hasFocus()&&v.isAttachedToWindow())switchTo(n,false);},300);
            };
            b.setOnFocusChangeListener(style);
            b.setBackground(null);b.setTextColor(current?ACCENT:MUTED);
            if(current)ui.put(body,new View(a),48,y+7,3,25).setBackgroundColor(ACCENT);
        }
    }
    private void moveSide(int delta){
        int n=clamp(side+delta,sources.size());
        if(n==side)return;
        int old=side;side=n;
        if(n/SIDE!=old/SIDE)redraw("s"+n);
        else go("s"+n);
    }
    private void header(){
        TextView title=ui.label(body,name(),X,82,153,40,name().length()>7?17:21,INK,true);
        fitName(title,153,16);
        title.setContentDescription(name());
        int current=pending!=null?pending.feed.tab:retry!=null?retry.feed.tab:feed().tab;
        List<Integer> tabs=new ArrayList<>();
        tabs.add(HOME);
        if(ranked())tabs.add(RANK);
        if(browse())tabs.add(CATEGORY);
        String[] labels={"推荐","榜单",catalogName()};
        for(int i=0;i<tabs.size();i++){
            int n=tabs.get(i),x=369+i*75;
            String left=i==0?"side":"t"+tabs.get(i-1),right=i==tabs.size()-1?"search":"t"+tabs.get(i+1);
            pill("t"+n,labels[n],x,84,70,35,current==n,()->choose(n),k->{
                if(k==D)choose(n);else edges(k,left,right,"top",null);
            });
        }
        boolean ok=pending==null&&retry==null;
        boolean prev=ok&&!filtered()&&feed().page>1,next=ok&&more();
        String last="t"+tabs.get(tabs.size()-1);
        pill("search","搜本平台",369+75*tabs.size(),85,104,34,false,()->host.search(source()),
            k->edges(k,last,prev?"prev":next?"next":null,"top",landing()));
        if(prev)pill("prev","上一页",748,85,79,34,false,()->turn(-1),k->edges(k,"search",next?"next":null,"top",landing()));
        if(next)pill("next","下一页",833,85,79,34,false,()->turn(1),k->edges(k,prev?"prev":"search",null,"top",landing()));
    }
    private void choose(int tab){
        if(refreshing&&feed().tab!=tab){cancel();host.refreshLabel();}
        if(pending!=null){pending.enter=true;go(landing());return;}
        if(retry!=null&&tab==retry.feed.tab){go("retry");return;}
        retry=null;state.origin="";
        if(menu()==null){load(state.home,1,true,false);return;}
        if(tab!=feed().tab)a.menuChanged();
        Feed target=tab==HOME?state.home:tab==RANK?state.rank:state.category;
        if(target==null){
            if(tab==RANK){openRank(menu().ranks.get(0));return;}
            grid();return;
        }
        if(target.data==null){load(target,1,true,false);return;}
        state.select(target);
        redraw(tab==CATEGORY&&classified()&&!rows().isEmpty()?groupKey():landing());
    }
    private void grid(){
        retry=null;
        Section start=menu().firstCategory();
        if(start!=null){apply(start,Collections.emptyMap());return;}
        Feed target=new Feed(CATEGORY,null,Collections.emptyMap());
        if(state.directory==null||state.directory.rows.isEmpty()){load(target,1,true,false);return;}
        target.commit(state.directory,1,false);
        state.select(target);redraw("t2".equals(at)&&classified()?groupKey():landing());
    }
    private void apply(Section section,Map<String,String> filters){
        retry=null;
        if(section.ranked()){openRank(section,filters);return;}
        Feed existing=state.category;
        if(existing!=null&&existing.matches(section,filters)&&existing.page==1&&!existing.data.rows.isEmpty()){
            state.select(existing);redraw(landing());return;
        }
        load(new Feed(CATEGORY,section,filters),1,true,false);
    }
    private void message(){
        if(pending==null&&retry==null&&feed().data==null)return;
        Request task=retry!=null?retry:pending;
        Section section=task==null?null:task.feed.section;
        String what=section!=null?section.name:menu()==null?"平台内容":task!=null&&task.feed.tab==CATEGORY?"首页片单":"推荐";
        String text=retry!=null?what+" · 第 "+retry.page+" 页加载失败":
            pending!=null?"正在加载"+what+"…":"本页暂无剧目";
        ui.status(body,text,X+15,208,661,pending!=null);
        if(pending!=null)return;
        boolean showCategories=classified()||ranked();
        if(retry!=null)pill("retry","重试",X+15,286,106,39,true,()->request(retry),k->edges(k,"side","retrySearch","t"+retry.feed.tab,null));
        int x=retry==null?X+15:X+133;
        pill("retrySearch","搜本平台",x,286,122,39,true,()->host.search(source()),
            k->edges(k,retry!=null?"retry":"side",showCategories?"browseNow":null,tabId(),null));
        if(showCategories)pill("browseNow",classified()?"浏览分类":"查看榜单",x+137,286,121,39,false,
            ()->{if(classified())openGroups();else allRanks();},
            k->edges(k,"retrySearch",null,tabId(),null));
    }

    private boolean recommendation(String key){
        return feed().tab==HOME&&(!key.startsWith("p")||!state.lineup.chart);
    }
    private void open(String key,Library.Show show){
        if(recommendation(key))host.openRecommendation(show);else host.open(show);
    }
    private void frame(FrameLayout box,int width,String key,Library.Show show,Arrow arrow,Runnable select){
        String season=OnlineLists.season(show.latest());
        if(!key.startsWith("c"))ui.seasonBadge(box,show.latest(),width);
        box.setContentDescription(season.isEmpty()?show.title:show.title+"，"+season);
        box.setOnFocusChangeListener((v,f)->{
            ui.focusCard(box,f);
            if(f&&select!=null)select.run();
            host.prefetch(v,show,f);
        });
        wire(box,key,()->open(key,show),arrow);
    }
    private void entry(FrameLayout box,String id,Library.Show show,int position,int w,int h,Arrow arrow,Runnable select){
        int col=position==1?0xffffd287:position==2?0xffdadcec:position==3?0xfff89b76:MUTED;
        String sequence=position>0?digits(position):"";
        int offset=position>0?36:5;
        TextView num=ui.label(box,sequence,0,0,35,h,position>=100?15:19,col,true);
        num.setGravity(Gravity.CENTER);
        image(box,show.latest().poster,offset,4,36,h-8);
        String season=OnlineLists.season(show.latest());
        String genreName=id.startsWith("r")&&!show.latest().tags.isEmpty()?show.latest().tags.get(0):"";
        String label=season+(season.isEmpty()||genreName.isEmpty()?"":"  ·  ")+genreName;
        int textWidth=w-offset-49;
        int split=Math.min(26,h/2);
        TextView title=ui.label(box,show.title,offset+45,0,textWidth,label.isEmpty()?h:split+2,16,INK,true);
        TextView genre=label.isEmpty()?null:ui.label(box,label,offset+45,split,textWidth,h-split-2,14,MUTED,false);
        if(label.isEmpty())wrap(title);
        box.setContentDescription((position>0?"第 "+position+" 名  ":"")+show.title+(season.isEmpty()?"":"，"+season));
        box.setOnFocusChangeListener((v,f)->{
            box.setBackground(f?ui.box(INK,0,7):null);
            num.setTextColor(f?0xffab3625:col);title.setTextColor(f?BG:INK);
            if(genre!=null)genre.setTextColor(f?0xff454753:MUTED);
            if(f)select.run();
            host.prefetch(v,show,f);
        });
        wire(box,id,()->open(id,show),arrow);
    }
    private void visual(boolean rank){
        boolean single=!rank&&state.lineup.single();
        int w=rank?336:single?W:440,h=rank?284:single?316:181;
        visual=ui.put(body,new FrameLayout(a),rank?576:X,rank?220:129,w,h);
        visual.setBackground(ui.box(0xff242938,0,11));visual.setClipToOutline(true);
        artwork=ui.put(visual,new ImageView(a),0,0,w,h);
        ui.put(visual,new View(a),0,0,w,h).setBackground(new GradientDrawable(
            rank?GradientDrawable.Orientation.BOTTOM_TOP:GradientDrawable.Orientation.LEFT_RIGHT,
            rank?new int[]{0xf6080b12,0xd2080b12,0xb5080b12,0x20080b12,0}:
                 new int[]{0xea080b12,0xd6080b12,0xc4080b12,0x9d080b12,0}));
        if(rank){
            visualMeta=ui.label(visual,"",16,153,304,27,14,0xffffdfab,true);
            visualTitle=ui.headline(visual,"",16,181,304,65,25);
            ui.label(visual,"确定查看详情",16,246,302,27,14,MUTED,false);
        }else{
            visualAction=ui.label(visual,"",21,13,260,26,16,0xffffdfab,true);
            visualTitle=ui.headline(visual,"",21,single?107:46,single?419:267,85,34);
            visualMeta=ui.label(visual,"",22,single?198:136,single?423:262,29,15,0xffffe4ba,false);
            if(single&&(more()||feed().page>1))ui.label(visual,"第 "+feed().page+" 页",22,259,200,29,15,INK,false);
        }
        wrap(visualTitle);
        visualTitle.setShadowLayer(ui.u(5),0,ui.u(1),0xa00d060b);
    }
    private void feature(int index){
        feed().hero=index;feature(rows().get(index));
    }
    private void feature(Library.Show show){
        if(visual.getTag()==show)return;
        String season=OnlineLists.season(show.latest());
        visual.setTag(show);visual.setContentDescription(season.isEmpty()?show.title:show.title+"，"+season);
        a.posters.art(artwork,a.station,show.latest(),true);
        String title=show.title,subtitle=meta(show);
        if(feed().tab==HOME){
            visualAction.setText(host.recommendationAction(show));
            int split=title.indexOf('：');
            if(split>0&&split<=10&&title.length()>split+1&&title.length()-split<=16){
                subtitle=(season.isEmpty()?"":season+"  ·  ")+title.substring(split+1);
                title=title.substring(0,split);
            }
            ui.bindHeroTitle(visualTitle,title,state.lineup.single()?419:267,34);
        }else{
            int rank=feed().chart.rank(feed().data,show);
            if(rank>0)subtitle="第 "+rank+" 名"+(subtitle.isEmpty()?"":"   /   "+subtitle);
        }
        visualTitle.setText(title);visualMeta.setText(subtitle);
    }
    private void recommend(){
        chartPreview();
        List<Library.Show> rows=rows();
        List<Shortcut> shortcuts=menu().shortcuts();
        List<Library.Show> suggestions=state.lineup.side;
        boolean chart=state.lineup.chart;
        int last=browse()?Math.min(6,shortcuts.size()):-1,size=suggestions.size();
        int start=PosterRow.first(feed().cursor);
        String down=last>=0?"q0":rows.size()>1?"c"+start:more()?"next":null;
        visual(false);feature(clamp(feed().hero,rows.size()));
        visual.setOnFocusChangeListener((v,f)->{
            ui.outline(visual,f,11);
            if(f){feed().cursor=0;feature(0);}
            host.prefetch(v,(Library.Show)v.getTag(),f);
        });
        wire(visual,"hero",()->host.openRecommendation((Library.Show)visual.getTag()),k->edges(k,"side",size==0?null:"p0","t0",down));
        if(chart){
            Section first=menu().ranks.get(0);
            TextView heading=pill("chart",first.name,671,129,240,30,false,()->{
                state.origin="chart";openRank(first);
            },k->edges(k,"hero",null,"t1","p0"));
            heading.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
            heading.setPadding(ui.u(6),0,ui.u(82),0);
            TextView all=ui.label(body,"看全榜 ›",833,129,73,30,14,MUTED,false);
            all.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
            View.OnFocusChangeListener style=heading.getOnFocusChangeListener();
            heading.setOnFocusChangeListener((v,f)->{
                style.onFocusChange(v,f);all.setTextColor(f?BG:MUTED);
            });
        }else if(size>0){
            ui.label(body,"本页推荐",675,132,146,26,16,INK,true);
            ui.label(body,"第 "+feed().page+" 页",815,132,97,26,13,MUTED,false).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        }
        for(int i=0;i<size;i++){
            int n=i;Library.Show show=suggestions.get(i);
            FrameLayout item=ui.put(body,new FrameLayout(a),670,161+n*50,242,48);
            entry(item,"p"+n,show,state.lineup.rank(show),242,48,
                k->edges(k,"hero",null,n==0?(chart?"chart":ranked()?"t1":browse()?"t2":"search"):"p"+(n-1),
                    n+1<size?"p"+(n+1):last>=0?"q"+last:down),()->feature(show));
        }
        int width=Math.min(172,W/Math.max(1,last+1));
        for(int i=0;i<=last;i++){
            int n=i;
            String label=n==last?menu().shortcutTitle()+" ›":shortcuts.get(n).title;
            int column=n*PosterRow.WIDTH/(last+1);
            TextView chip=pill("q"+n,label,X+n*width,state.lineup.single()?465:317,width-2,32,false,()->{
                if(n==last)allShortcuts(shortcuts);
                else {
                    state.origin="q"+n;
                    Shortcut choice=shortcuts.get(n);apply(choice.section,choice.extend);
                }
            },k->{
                if(k==D&&rows.size()>1){
                    state.posters.reset();
                    poster(Math.min(rows.size()-1,start+column));
                }else if(k==D&&more())go("next");
                else edges(k,n==0?"side":"q"+(n-1),n==last?null:"q"+(n+1),size>0&&n*3>last*2?"p"+(size-1):"hero",null);
            });
            chip.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(width<85?14:15));
        }
        if(last<0&&rows.size()>1)ui.label(body,"更多推荐",X,317,W,32,17,MUTED,true);
        for(int i=start;i<Math.min(start+PosterRow.WIDTH,rows.size());i++){
            int n=i,c=i-start,x=X+c*101;
            Library.Show show=rows.get(n);
            FrameLayout box=ui.put(body,new FrameLayout(a),x,353,89,121);
            ui.posterCard(box);
            TextView fallback=ui.headline(box,show.title,7,14,75,96,17);
            Library.Season season=show.latest();
            ImageView tile=ui.put(box,new ImageView(a),0,0,89,121);
            String art=season.artwork();
            a.posters.bind(tile,a.station,art.isEmpty()?season.wide:art,fallback,
                art.isEmpty()||art.equals(season.wide)?"":season.wide);
            TextView title=ui.label(body,show.title,x,476,89,36,14,INK,false);
            wrap(title);
            title.setGravity(Gravity.START|Gravity.TOP);
            frame(box,89,"c"+n,show,k->{
                if(k==L&&n==1){go("side");return;}
                if(k==U&&start==1){go(last<0?"hero":"q"+(c*(last+1)/PosterRow.WIDTH));return;}
                int next=state.posters.move(n,k==U||k==L?-1:1,k==U||k==D,rows.size());
                if(next!=n)poster(next);
                else if(k==D&&more())turn(1);
            },()->{feed().cursor=n;feature(n);});
        }
    }
    private void poster(int index){
        String key="c"+index;
        if(views.containsKey(key))go(key);
        else{feed().cursor=feed().hero=index;redraw(key);}
    }
    private void allShortcuts(List<Shortcut> shortcuts){
        if(shortcuts.isEmpty()){state.origin=at;grid();return;}
        List<String> labels=new ArrayList<>();labels.add(menu().featuredField()!=null?"全部":menu().startLabel());
        for(Shortcut item:shortcuts)labels.add(item.title);
        String origin=at;
        pick(menu().shortcutTitle(),labels,0,n->{
            state.origin=origin;
            if(n==0){
                if(menu().featuredField()!=null)apply(shortcuts.get(0).section,Collections.emptyMap());
                else grid();
            }else{
                Shortcut item=shortcuts.get(n-1);apply(item.section,item.extend);
            }
        });
    }
    private OnlineLists.PageFocus rankPages(Feed target){
        return rankPositions.chart(source(),target.section.id,target.filters);
    }
    private void rememberRank(){
        if(filtered()||rows().isEmpty())return;
        rankPages(feed()).remember(feed().page,feed().cursor,rows().get(feed().cursor));
    }
    private void openRank(Section section){openRank(section,Collections.emptyMap());}
    private void openRank(Section section,Map<String,String> filters){
        if(feed().tab==RANK&&feed().matches(section,filters)&&retry==null){
            if(filtered())filterChart("");else redraw(landing());
            return;
        }
        Feed target=new Feed(RANK,section,filters);
        target.restore=rankPages(target).latest();
        load(target,target.restore==null?1:target.restore.page,true,false);
    }
    private void allRanks(){
        List<String> labels=new ArrayList<>();
        for(Section s:menu().ranks)labels.add(s.name);
        pick("全部榜单",labels,Math.max(0,menu().ranks.indexOf(feed().section)),i->openRank(menu().ranks.get(i)));
    }
    private void filterChart(String tag){
        feed().cursor=feed().chart.choose(tag,feed().cursor);
        redraw(landing());
    }
    private void rankFilter(){
        if(!feed().section.fields.isEmpty()){openFilters();return;}
        List<String> labels=new ArrayList<>();labels.add("全部");labels.addAll(feed().chart.tags);
        pick("榜内筛选 · "+feed().section.name,labels,Math.max(0,labels.indexOf(feed().chart.tag)),
                i->filterChart(i==0?"":labels.get(i)));
    }
    private void ranking(){
        List<Library.Show> rows=rows();
        boolean canFilter=!feed().section.fields.isEmpty()||!feed().chart.tags.isEmpty();
        int count=Math.min(4,menu().ranks.size()),slots=count+(count<menu().ranks.size()?1:0);
        int current=menu().ranks.indexOf(feed().section);
        String active="q"+Math.min(current,count);
        int width=Math.min(169,(W-(canFilter?140:0))/slots);
        for(int i=0;i<slots;i++){
            int n=i;
            Section section=n<count?menu().ranks.get(n):null;
            Runnable select=()->{if(section==null)allRanks();else openRank(section);};
            TextView b=pill("q"+n,section==null?"更多 ›":section.name,X+n*width,134,width-3,35,
                section==feed().section||section==null&&current>=count,select,k->{
                    if(k==D)select.run();
                    else edges(k,n==0?"side":"q"+(n-1),n+1<slots?"q"+(n+1):canFilter?"rankFilter":null,"t1",null);
                });
            if(section!=null&&section.name.length()>6)b.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(14));
        }
        if(canFilter)pill("rankFilter",filtered()?feed().chart.tag+" ×":"筛题材  ▾",778,134,134,35,filtered(),this::rankFilter,
            k->edges(k,"q"+(slots-1),null,"t1",landing()));
        String byline=feed().section.selection(feed().filters,current>=count);
        if(!byline.isEmpty())ui.label(body,byline,X+4,177,W-268,30,14,MUTED,false);
        if(rows.isEmpty()){
            ui.label(body,"本页暂无上榜剧目",260,281,605,44,22,INK,true);
            pill("modify","选择其他榜单",259,350,167,42,true,this::allRanks,k->edges(k,"side",more()?"next":null,active,null));
            return;
        }
        visual(true);feature(feed().cursor);
        TextView range=ui.label(body,"",X+W-260,177,260,30,14,MUTED,false);
        range.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        FrameLayout[] cells=new FrameLayout[5];
        for(int i=0;i<cells.length;i++)cells[i]=ui.put(body,new FrameLayout(a),X,220+57*i,344,53);
        rankWindow(cells,range,active,canFilter);
    }
    // Reuse the five focusable entries across windows, including during key repeats.
    private void rankWindow(FrameLayout[] cells,TextView range,String active,boolean canFilter){
        List<Library.Show> rows=rows();
        int start=feed().cursor/5*5;
        String scope=filtered()?"筛选结果":"第 "+feed().page+" 页";
        String caption=scope+"   ·   "+OnlineLists.range(start,rows.size(),5);
        range.setText(caption);
        for(FrameLayout box:cells){
            if(box.getTag()!=null)views.remove(box.getTag());
            for(int i=0;i<box.getChildCount();i++)if(box.getChildAt(i) instanceof ImageView)
                a.posters.cancel((ImageView)box.getChildAt(i));
            box.removeAllViews();
        }
        for(int i=start;i<Math.min(start+5,rows.size());i++){
            int n=i;
            Library.Show show=rows.get(n);
            FrameLayout box=cells[i-start];
            box.setTag("r"+n);box.setVisibility(View.VISIBLE);
            entry(box,"r"+n,show,feed().chart.rank(feed().data,show),344,53,k->{
                if(k==L)go("side");
                else if(k==R)go(canFilter?"rankFilter":active);
                else if(k==U&&n==0){
                    if(!filtered()&&feed().page>1)turn(-1,true);else go(active);
                }
                else if(k==D&&n==rows.size()-1){if(more())turn(1,true);}
                else{
                    int next=n+(k==U?-1:1);feed().cursor=next;
                    if(next/5!=n/5)rankWindow(cells,range,active,canFilter);
                    go("r"+next);
                }
            },()->{feed().cursor=n;rememberRank();feature(n);});
        }
        for(int i=rows.size()-start;i<cells.length;i++)cells[i].setVisibility(View.INVISIBLE);
    }
    private int activeGroup(){
        List<CategoryTab> tabs=menu().tabs();
        for(int i=0;i<tabs.size();i++)if(tabs.get(i).contains(feed().section))return i;
        return 0;
    }
    private int currentGroup(){return state.group<0?activeGroup():state.group;}
    private int groupLimit(){
        for(Section section:menu().categories)if(!section.fields.isEmpty())return 4;
        return 6;
    }
    private String groupKey(){return "group"+Math.min(groupLimit(),currentGroup());}
    private String tagKey(){
        List<CategoryTab> tabs=menu().tabs();
        if(tabs.isEmpty())return "group0";
        CategoryTab tab=tabs.get(currentGroup());
        int index=0;
        if(tab.direct!=null){
            Field field=tab.direct.primary();
            if(field==null)return groupKey();
            if(tab.contains(feed().section))index=field.index(feed().filters);
        }else index=tab.index(menu(),feed().section);
        return "tag"+index;
    }
    private void openGroups(){
        List<CategoryTab> tabs=menu().tabs();
        if(tabs.isEmpty()){choose(HOME);return;}
        List<String> labels=new ArrayList<>();
        for(CategoryTab tab:tabs)labels.add(tab.name);
        pick("全部分类",labels,feed().tab==CATEGORY?currentGroup():-1,n->{
            CategoryTab target=tabs.get(n);
            if(retry!=null||feed().tab!=CATEGORY){
                if(target.direct!=null)apply(target.direct,Collections.emptyMap());
                else pick("选择"+target.name,target.labels(menu()),-1,j->assignValue(target,j));
            }else selectGroup(n);
        });
    }
    private void selectGroup(int n){
        CategoryTab tab=menu().tabs().get(n);
        if(tab.direct!=null&&tab.direct!=feed().section){apply(tab.direct,Collections.emptyMap());return;}
        state.group=n;
        if(tab.direct!=null&&tab.direct.primary()==null)redraw(landing());
        else redraw(tagKey());
    }
    private void assignValue(CategoryTab tab,int value){
        if(tab.direct==null){
            Section section=tab.choice(menu(),value);
            if(section==null)grid();else apply(section,Collections.emptyMap());
        }else{
            Map<String,String> selected=new LinkedHashMap<>();
            if(tab.direct==feed().section)selected.putAll(feed().filters);
            tab.direct.primary().assign(selected,value);
            apply(tab.direct,selected);
        }
    }
    private void clearChoice(){
        if(feed().section!=null&&!feed().section.fields.isEmpty())apply(feed().section,Collections.emptyMap());
        else grid();
    }
    private void choiceBar(){
        List<CategoryTab> tabs=menu().tabs();
        if(tabs.isEmpty()){
            pill("group0","返回推荐",X,134,126,35,true,()->choose(HOME),k->edges(k,"side",null,"t2",landing()));
            return;
        }
        int current=currentGroup(),limit=groupLimit();
        CategoryTab selected=tabs.get(current);
        Field primary=selected.direct==null?null:selected.direct.primary();
        boolean multi=primary!=null;
        int count=Math.min(limit,tabs.size());
        int slots=count+(count<tabs.size()?1:0);
        int width=Math.min(124,(W-(multi?213:0))/slots);
        for(int i=0;i<slots;i++){
            int n=i;
            boolean extra=n>=count;
            Runnable action=()->{if(extra)openGroups();else selectGroup(n);};
            TextView b=pill("group"+n,extra?"更多 ›":tabs.get(n).name,X+n*width,134,width-4,35,
                n==Math.min(activeGroup(),count),action,k->{
                    if(k==D){
                        if(extra)openGroups();
                        else if(n==current&&selected.direct!=null&&primary==null&&selected.contains(feed().section))go(landing());
                        else selectGroup(n);
                    }else if(k==U)go("t2");
                    else if(k==L&&n==0)go("side");
                    else if(k==R&&n==slots-1){if(multi)go("advanced");}
                    else{
                        int next=n+(k==R?1:-1);
                        if(next<count&&tabs.get(next).direct==null&&next!=current){
                            state.group=next;redraw("group"+next);
                        }else go("group"+next);
                    }
                });
            if(width<95)b.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(14));
        }
        if(multi){
            pill("advanced","更多筛选 ›",708,134,122,35,false,this::openFilters,
                k->edges(k,"group"+(slots-1),"clear","t2",tagKey()));
            pill("clear","清空",836,134,76,35,false,this::clearChoice,k->edges(k,"advanced",null,"t2",tagKey()));
        }
        line(X,176,W,1);
        if(primary==null&&selected.direct!=null)return;
        List<String> labels=new ArrayList<>();
        int picked;
        if(primary!=null){
            labels.addAll(primary.labels());picked=selected.contains(feed().section)?primary.index(feed().filters):0;
            ui.label(body,primary.label(),X,182,57,32,14,MUTED,false);
        }else{
            labels.addAll(selected.labels(menu()));
            picked=selected.index(menu(),feed().section);
        }
        List<Integer> shown=OnlineLists.visible(labels.size(),picked,7);
        int begin=X+(multi?57:0),step=Math.min(124,(X+W-begin)/shown.size());
        for(int i=0;i<shown.size();i++){
            int col=i,value=shown.get(i);
            String title=value<0?"更多 ›":labels.get(value);
            TextView chip=pill("tag"+value,title,begin+col*step,181,step-3,33,
                current==activeGroup()&&picked==value,()->{
                    if(value<0)pick(primary==null?"全部"+selected.name:primary.label(),labels,
                        current==activeGroup()?picked:-1,j->assignValue(selected,j));
                    else assignValue(selected,value);
                },k->edges(k,col==0?"side":"tag"+shown.get(col-1),
                    col+1<shown.size()?"tag"+shown.get(col+1):null,multi&&col==shown.size()-1?"advanced":groupKey(),landing()));
            if(step<99)chip.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(14));
        }
    }
    private void empty(){
        boolean reset=!feed().filters.isEmpty()||feed().page!=1||feed().section!=menu().firstCategory();
        boolean restore=state.previous!=null;
        boolean clear=reset&&restore&&!state.previous.matches(menu().firstCategory(),Collections.emptyMap());
        String resetLabel=menu().all!=null?"查看全部":!feed().filters.isEmpty()?"清空条件":"查看首页片单";
        boolean restoredAll=restore&&menu().all!=null&&state.previous.section==menu().all;
        String action=restoredAll?"查看全部":restore?"撤销上次选择":reset?resetLabel:"返回推荐";
        ui.label(body,"本页暂无符合条件的剧目",237,269,653,48,23,INK,true);
        if(more())ui.label(body,"试试下一页",237,318,647,28,15,MUTED,false);
        pill("undo",action,237,375,169,41,true,()->{
            if(restore||!reset)undo();else grid();
        },
            k->edges(k,"side","modify",tagKey(),null));
        String modify=!classified()?"搜本平台":feed().filters.isEmpty()?"重新选择":"修改条件";
        pill("modify",modify,418,375,141,41,false,()->{
            if(!classified())host.search(source());
            else if(!feed().filters.isEmpty())openFilters();else openGroups();
        },k->edges(k,"undo",clear?"clearAll":more()?"next":null,tagKey(),null));
        if(clear)pill("clearAll",resetLabel,571,375,146,41,false,this::grid,
            k->edges(k,"modify",more()?"next":null,tagKey(),null));
    }
    private void undo(){
        if(state.previous!=null){
            Feed target=state.previous;state.previous=null;state.group=-1;
            state.active=state.category=target;redraw(landing());return;
        }
        String target=state.origin.isEmpty()?"hero":state.origin;
        state.origin="";state.select(state.home);
        if(state.home.data==null)load(state.home,1,true,false);else redraw(target);
    }
    private void genres(){
        choiceBar();
        List<Library.Show> rows=rows();
        String label=menu().scope(feed().section,feed().filters);
        ui.label(body,label,X+4,217,W-268,32,15,MUTED,false);
        if(rows.isEmpty()){empty();return;}
        int start=feed().cursor/5*5;
        ui.label(body,"第 "+feed().page+" 页   ·   "+OnlineLists.range(start,rows.size(),5),X+W-260,217,260,32,15,MUTED,false)
            .setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        TextView foot=ui.label(body,"",X,478,W,32,15,MUTED,false);
        for(int i=start;i<Math.min(start+5,rows.size());i++){
            int n=i,x=X+(i-start)*142;
            Library.Show show=rows.get(n);
            FrameLayout box=ui.put(body,new FrameLayout(a),x,258,129,175);
            ui.posterCard(box);
            TextView fallback=ui.headline(box,show.title,8,30,113,110,17);
            Library.Season season=show.latest();
            String image=season.poster.isEmpty()?season.wide:season.poster;
            if(!image.isEmpty()){
                ImageView poster=ui.put(box,new ImageView(a),0,0,129,175);
                a.posters.bind(poster,a.station,image,fallback);
            }
            TextView title=ui.label(body,show.title,x,438,129,36,14,INK,false);
            wrap(title);
            title.setGravity(Gravity.START|Gravity.TOP);
            frame(box,129,"g"+n,show,k->{
                if(k==L||k==R)edges(k,n==start?"side":"g"+(n-1),n<start+4&&n+1<rows.size()?"g"+(n+1):null,null,null);
                else if(k==U&&start==0)go(tagKey());
                else if(k==D&&start+5>=rows.size()){if(more())turn(1);}
                else{feed().cursor=clamp(n+(k==D?5:-5),rows.size());redraw("g"+feed().cursor);}
            },()->{feed().cursor=n;foot.setText(hint(show));});
        }
        foot.setText(hint(rows.get(feed().cursor)));
    }
    private String hint(Library.Show show){
        String info=meta(show);
        return show.title+(info.isEmpty()?"":"   ·   "+info);
    }

    private void pick(String title,List<String> labels,int selected,TagPicker.Pick choice){
        if(labels.isEmpty()||picker!=null)return;
        cancelPreview();
        String origin=at;
        host.blockHeader(true);
        picker=new TagPicker(a,body,title,labels,selected,index->{
            picker=null;host.blockHeader(editing!=null);at=origin;choice.choose(index);
        },()->{
            picker=null;host.blockHeader(editing!=null);redraw(origin);
        });
        picker.show();
    }
    private String draftKey(int row){return "f"+row+"-"+editing.fields.get(row).index(draft);}
    private void openFilters(){
        editing=feed().section;
        if(editing==null||editing.fields.isEmpty()){editing=null;return;}
        filterOrigin=at;
        draft.clear();draft.putAll(feed().filters);
        draftPage=0;redraw(draftKey(0));
    }
    private void closeFilters(){
        editing=null;draft.clear();redraw(filterOrigin);
    }
    private void commitFilters(){
        Section section=editing;
        editing=null;at=filterOrigin;
        apply(section,new LinkedHashMap<>(draft));
    }
    private void moveDraftPage(int delta){
        int next=draftPage+delta;
        if(next<0||next*6>=editing.fields.size())return;
        draftPage=next;redraw(draftKey(next*6));
    }
    private void moveDraftRow(int index){
        if(index<0)return;
        if(index>=editing.fields.size()){go("apply");return;}
        if(index/6!=draftPage){draftPage=index/6;redraw(draftKey(index));}
        else go(draftKey(index));
    }
    private void commitValue(int row,Field field,int index){
        field.assign(draft,index);
        redraw(draftKey(row));
    }
    private void compound(){
        for(View view:views.values()){view.setFocusable(false);view.setEnabled(false);}
        views.clear();
        View curtain=ui.put(body,new View(a),0,0,960,540);
        curtain.setBackgroundColor(SCRIM);curtain.setOnClickListener(v->closeFilters());
        FrameLayout box=ui.put(body,new FrameLayout(a),206,119,706,393);
        box.setBackground(ui.dialogSurface());box.setClickable(true);
        ui.label(body,editing.name+"  /  组合筛选",226,132,360,41,21,INK,true);
        int start=draftPage*6,end=Math.min(start+6,editing.fields.size());
        for(int i=start;i<end;i++){
            int row=i,y=183+(row-start)*40;
            Field field=editing.fields.get(row);
            ui.label(body,field.label(),228,y,67,35,15,MUTED,false);
            List<String> names=field.labels();
            int selected=field.index(draft);
            List<Integer> shown=OnlineLists.visible(names.size(),selected,6);
            int width=Math.min(116,604/shown.size());
            for(int col=0;col<shown.size();col++){
                int j=col,v=shown.get(col);
                String label=v<0?"更多 ›":names.get(v);
                TextView control=pill("f"+row+"-"+v,label,294+j*width,y,width-3,35,v==selected,()->{
                    if(v<0)pick(field.label(),names,selected,n->commitValue(row,field,n));
                    else commitValue(row,field,v);
                },k->{
                    if(k==U||k==D)moveDraftRow(row+(k==D?1:-1));
                    else {
                        int next=j+(k==L?-1:1);
                        if(next>=0&&next<shown.size())go("f"+row+"-"+shown.get(next));
                    }
                });
                control.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(label.length()>5?14:16));
            }
        }
        line(227,431,665,1);
        TextView footer=ui.label(body,draft.isEmpty()?"全部"+editing.name:editing.selection(draft),228,438,363,66,14,MUTED,false);
        footer.setMaxLines(2);
        pill("empty","重置",605,451,105,39,true,()->{draft.clear();redraw("empty");},
            k->edges(k,null,"apply",draftKey(end-1),null));
        pill("apply","查看结果",725,451,164,39,true,this::commitFilters,
            k->edges(k,"empty",null,draftKey(end-1),null));
    }
}

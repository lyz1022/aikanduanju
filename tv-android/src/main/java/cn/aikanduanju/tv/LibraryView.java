package cn.aikanduanju.tv;

import android.view.*;
import android.widget.*;
import java.util.*;
import org.json.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;

final class LibraryView {
    private static final int FEATURED=0, CONTINUE=1, RECENT=2, LOCAL=3, ONLINE=4, FAVORITES=5;
    private static final String[] TABS={"精选","接着看","最近更新","本地片库","在线观看","我的收藏"};
    final MainActivity a;
    final Ui ui;
    final List<Library.Show> all;
    final Directory account;
    final RecentChoices recent;
    final Map<String,JSONObject> marks;
    final Map<String,Library.Season> localSeasons;
    private final Map<String,Library.Show> onlineRecent;
    private final WatchShelf watches;
    private Runnable dwell;
    private SeasonCatalog.Read backgroundRead;
    private View catalogCandidate;
    private final TextView[] tabs=new TextView[TABS.length];
    private final List<View> headerItems=new ArrayList<>();
    private TextView memberButton,searchButton;
    private TextView refreshButton;
    private boolean checking;
    private TvUpdates changes=new TvUpdates();
    private List<Library.Show> chart=Collections.emptyList(),saved=Collections.emptyList();
    private boolean changedLoaded,updatesFailed,favoritesLoaded,saving;
    private Station feedReader;
    private FrameLayout page;
    private boolean fromFeatured,fromHeader;
    private List<Library.Show> featuredPage=Collections.emptyList();
    private boolean featuredLoaded,featuredChanged;
    private final OnlineShelf online;
    private final LocalShelf local;
    final FavoriteShelf favorites;
    private final ChannelShelf channels;
    private SearchShelf searchView;
    private int tab;
    private Library.Show show;
    private boolean jumpToEpisode;

    LibraryView(MainActivity activity,List<Library.Show> items,WatchShelf watches,RecentChoices choices) {
        recent=choices;
        a=activity;ui=a.ui;all=items;account=a.directory;
        this.watches=watches;
        marks=watches.marks;localSeasons=watches.local;onlineRecent=watches.remote;
        tab=FEATURED;
        local=new LocalShelf(this);
        favorites=new FavoriteShelf(this);
        online=new OnlineShelf(this);
        channels=new ChannelShelf(this);
    }

    List<Library.Show> visibleLocal(){
        return Library.visibleShows(all,tab==LOCAL && local.revealed() && account.localAdult);
    }
    void confirmVisibility(){
        if(account.mayConfirm)TvDialog.show(a,page,local.eyeButton(),"显示成人内容",
            "确认你已年满 18 周岁后，本次浏览可显示已授权的分级内容。",
            "离开本地片库后自动隐藏。","我已年满 18 岁",a::confirmLibraryVisibility);
    }
    void blockHeader(boolean blocked){
        for(View item:headerItems){
            item.setFocusable(!blocked);
            item.setEnabled(!blocked);
            item.setImportantForAccessibility(blocked?View.IMPORTANT_FOR_ACCESSIBILITY_NO:View.IMPORTANT_FOR_ACCESSIBILITY_AUTO);
        }
    }
    List<Library.Show> history(){return watches.history();}
    void restoreSeason(Library.Season s){
        s.apply(marks.get(s.key()));
        Library.VisitHistory.restore(s,localSeasons,onlineRecent);
    }
    void publish(Library.VisitHistory visit){visit.publish(localSeasons,onlineRecent);}
    List<Library.Show> recommendations(List<Library.Show> rows){
        List<Library.Show> result=SeriesPolicy.select(rows,watches);
        for(Library.Show item:result)project(item);
        return result;
    }
    String recommendationAction(Library.Show show){
        int episode=SeriesPolicy.verifiedNext(show,continuation(show));
        return episode>0?"继续第 "+show.latest().number+" 季第 "+episode+" 集":SeriesPolicy.action(show);
    }
    void openRecommendation(Library.Show item){
        if(item.choices.isEmpty()){open(item,false);return;}
        boolean choose=item.chooseSeason&&SeriesPolicy.verifiedNext(item,continuation(item))==0;
        start(item,!choose,choose);
    }
    private void start(Library.Show item,boolean play,boolean choose){
        cancelBrowsers();
        project(item);
        Library.Season s=item.latest();
        DetailView detail=new DetailView(this,item.forDetail(s),onlineRecent,this::returnFromDetail);
        detail.chooseSeason=choose;detail.startAtFirst=true;
        detail.open(s,play,false);
    }
    void project(Library.Show item){watches.project(item);}
    Library.Detail continuation(Library.Show item){return watches.verified(item.latest());}
    int knownTotal(Library.Season season){return season.catalogTotal;}
    void cancelSummary(){
        if(dwell!=null)a.main.removeCallbacks(dwell);
        dwell=null;
        catalogCandidate=null;
        if(backgroundRead!=null)backgroundRead.cancel();
        backgroundRead=null;
    }
    // The next screen cancels shelf reads. Transfer just this selection before
    // replacing the view so the in-flight request remains owned by the detail.
    SeasonCatalog.Read takeSummary(Library.Season target){
        SeasonCatalog.Read read=backgroundRead;
        if(read==null||!read.matches(a.station,account,target))return null;
        backgroundRead=null;
        cancelSummary();
        return read;
    }
    // Warm just the settled card. No playback tickets or changes to viewing state.
    void prefetch(View card,Library.Show item,boolean focused){
        if(!focused){if(catalogCandidate==card)cancelSummary();return;}
        cancelSummary();
        if(a.stopped||a.station==null||!a.station.television||a.directory!=account)return;
        Library.Season s=item.latest();
        if(s.mature||!account.online(s.source))return;
        if(s.online){
            if(localSeasons.containsKey(s.key()))return;
        }else if(tab!=LOCAL||s.lastPlayed>0||s.ready<=0||!account.local(s.source))return;
        catalogCandidate=card;
        schedule(item,s,null);
    }
    // A settled selection may need the real episode number or a verified total.
    // Only refresh labels on that selection. Background reads never open a player.
    void hydrate(Library.Show item,Runnable updated){
        cancelSummary();
        if(item==null||updated==null||a.stopped)return;
        project(item);
        Library.Season s=item.latest();
        if(s.mature||watches.verified(s)!=null)return;
        boolean missingNumber=s.lastPlayed>0&&s.resumeNumber==0&&!"merged".equals(s.resumeId);
        boolean needsTotal=(tab==FAVORITES||tab==CONTINUE||tab==FEATURED||tab==LOCAL&&s.validPosition())
            &&s.catalogTotal==0&&account.online(s.source);
        boolean needsInfo=s.online&&((tab==FEATURED||tab==FAVORITES)&&s.poster.isEmpty()
            ||tab==FEATURED&&!s.validPosition()&&s.description.isEmpty());
        if(!missingNumber&&!needsTotal&&!s.completed()&&!needsInfo)return;
        schedule(item,s,updated);
    }
    private void schedule(Library.Show item,Library.Season s,Runnable updated){
        int pageId=a.request();
        Station station=a.station;
        dwell=()->{
            if(!a.current(pageId)||a.stopped||station!=a.station||a.directory!=account||s!=item.latest())return;
            if(catalogCandidate!=null&&(!catalogCandidate.hasFocus()||!catalogCandidate.isShown()))return;
            long stamp=s.lastPlayed;
            try{
                SeasonCatalog.Read read=new SeasonCatalog.Read(station,account,item,s,localSeasons,a.main::post);
                backgroundRead=read;
                read.start(a.io,(info,failure)->{
                    if(backgroundRead!=read||!a.current(pageId)||a.stopped||a.station!=station||account!=a.directory)return;
                    backgroundRead=null;
                    if(failure instanceof Station.Denied denial){
                        // A card the member cannot open may return 403 even while
                        // the account is valid. Never sign out on speculative reads.
                        if(updated!=null||denial.code==401)a.denied(station);
                        return;
                    }
                    if(BuildConfig.DEBUG&&failure==null)android.util.Log.i("AikanCatalog",
                        (updated==null?"prefetch":"summary")+" local="+read.localMs+" online="+read.onlineMs);
                    if(updated==null||failure!=null||s!=item.latest()||s.lastPlayed!=stamp)return;
                    info.apply(s,station.user.isEmpty());
                    watches.remember(s,info);
                    updated.run();
                });
                // Optional labels keep their old 3 s budget. Opening the card removes
                // this timeout and leaves the regular online-only read deadline.
                dwell=()->{if(backgroundRead==read)cancelSummary();};
                a.main.postDelayed(dwell,3000);
            }catch(Station.Denied denied){a.denied(station);}
            catch(java.io.IOException invalid){ /* Incomplete card, keep its existing labels. */ }
        };
        a.main.postDelayed(dwell,updated==null?600:250);
    }
    int historySize(){return history().size();}
    void returnFromSettings(){
        home();
        if(memberButton.isInTouchMode())memberButton.requestFocusFromTouch();
        else focus(memberButton);
    }
    void afterConfirmation(LibraryView previous){
        if(account.local&&previous.account.actor==account.actor){
            tab=LOCAL;local.restore(previous.local);
            if(account.localAdult)local.revealAfterConfirmation();
        }
        home();
    }
    void backAction(Runnable action){a.backAction(action);}
    void repaint(){home();}
    void top(){
        cancelSummary();
        focus(tabs[tab]);
    }
    List<Library.Show> popular(String source){return online.popular(source);}
    void globalSearch(){
        if(tab==LOCAL&&local.revealed())local.hide();
        cancelBrowsers();
        searchView=new SearchShelf(this);
        searchView.showGlobal(online.selectedSource());
    }
    void search(String source){
        online.cancel();
        if(tab==LOCAL&&local.revealed())local.hide();
        searchView=new SearchShelf(this);
        searchView.show(source);
    }
    void exitSearch(){
        if(searchView!=null)searchView.cancel();
        boolean toHeader=fromHeader;
        fromHeader=false;searchView=null;home();
        if(toHeader)focus(searchButton);
    }
    private void returnFromDetail(){
        if(searchView!=null)searchView.results();else home();
    }
    void cancelBrowsers(){
        if(feedReader!=null)feedReader.cancel();
        feedReader=null;
        if(searchView!=null)searchView.cancel();
        online.cancel();
    }
    void refreshLabel(){
        if(refreshButton!=null)refreshButton.setText(tab==ONLINE&&refreshButton.hasFocus()?online.refreshLabel():"刷新");
    }
    private boolean available(int id){
        if(id==FAVORITES)return account.favorites&&a.station.television&&!account.sources.isEmpty();
        if(id==ONLINE)return !account.sources.isEmpty();
        if(id==FEATURED||id==CONTINUE)return true;
        return account.local||id==RECENT&&account.updates;
    }
    private void switchTab(int target){
        if(!available(target))return;
        if(tab!=target){
            a.menuChanged();
            if(tab==CONTINUE)fromFeatured=false;
            if(tab==LOCAL)local.hide();
            tab=target;
            if(tab==ONLINE)online.startAtPlatform();
            home();
            if(tab==LOCAL&&account.sync&&a.station.television)refreshPins();
        }else if(tab==LOCAL)local.enter();
        else if(tab==FAVORITES)favorites.enter();
        else if(tab==ONLINE)online.enter();
        else if(tab==FEATURED&&featuredChanged)home();
        else channels.enter();
    }
    // A deliberate switch into the local library is a sync point. No polling while watching or browsing.
    private void refreshPins(){
        int request=a.request();
        Station station=a.station;
        a.io.execute(()->{
            try{
                JSONArray rows=station.json("/api/offline?view=shelf&compact=1&adult=0").getJSONArray("items");
                a.runOnUiThread(()->{
                    if(!a.current(request)||station!=a.station||tab!=LOCAL||ui.stage.getChildCount()!=1)return;
                    if(!LocalPins.refresh(all,account.shelf(rows)))return;
                    View focused=page.findFocus();
                    int index=headerItems.indexOf(focused);
                    local.rememberTool(focused);
                    home();
                    if(index>=0)focus(headerItems.get(index));
                });
            }catch(Station.Denied expired){
                a.runOnUiThread(()->{if(a.current(request)&&a.station==station)a.denied(station);});
            }catch(Exception failure){
                a.runOnUiThread(()->{
                    if(a.current(request)&&a.station==station&&ui.stage.getChildCount()==1)
                        Toast.makeText(a,"片库未更新，请稍后刷新",Toast.LENGTH_SHORT).show();
                });
            }
        });
    }
    void refresh(){
        if(tab==ONLINE){
            if(checking)return;
            checking=true;
            String target=online.source();
            int request=a.request();
            Station station=a.station;
            a.io.execute(()->{
                Directory verified=null;
                boolean denied=false;
                try{verified=Directory.fetch(station,account.localAdult,account.localAdult&&!account.adult);}
                catch(Station.Denied expired){denied=true;}
                catch(Exception unavailable){ /* Preserve the authorized content on transient failure. */ }
                Directory current=verified;
                boolean revoked=denied;
                a.runOnUiThread(()->{
                    checking=false;
                    if(station!=a.station||a.directory!=account)return;
                    if(revoked||current!=null&&current.actor!=account.actor){a.denied(station);return;}
                    if(current!=null&&!account.sameAs(current)){
                        cancelBrowsers();a.refreshLibrary(next->{
                            if(next.available(ONLINE))next.tab=ONLINE;
                            next.home();
                        });return;
                    }
                    if(!a.current(request)||tab!=ONLINE||a.stopped||!target.equals(online.source()))return;
                    if(current==null){online.refreshFailed();return;}
                    featuredLoaded=false;featuredPage=Collections.emptyList();chart=Collections.emptyList();
                    online.refresh();
                });
            });
        }else{
            local.hide();
            a.refreshLibrary(next->{
                if(next.available(tab)){
                    next.tab=tab;
                    if(tab==LOCAL&&next.account.actor==account.actor)next.local.restore(local);
                }
                next.home();
            });
        }
    }

    private TextView nav(FrameLayout root,String text,int x,int w,boolean active,Runnable action){
        TextView item=ui.button(root,text,x,VisualSpec.HEADER_TOP,w,VisualSpec.HEADER_HEIGHT,false,action);
        View.OnFocusChangeListener style=(v,f)->{
            if(f)cancelSummary();
            item.setBackground(ui.box(f?INK:0,0,19));
            item.setTextColor(f?BG:active?INK:MUTED);
        };
        item.setOnFocusChangeListener(style);
        style.onFocusChange(item,false);
        if(active)ui.put(root,new View(a),x+w/2-11,68,22,3).setBackground(ui.box(ACCENT,0,2));
        return item;
    }
    private void header(FrameLayout root){
        ImageView logo=ui.put(root,new ImageView(a),49,32,28,28);
        logo.setImageResource(R.drawable.brand);
        ui.label(root,"爱看短剧",85,28,112,36,21,INK,true);
        headerItems.clear();List<View> bar=headerItems;
        boolean compact=available(FAVORITES);
        int x=compact?200:218;
        for(int i=0;i<TABS.length;i++){
            if(!available(i))continue;
            int n=i,w=compact?(i==0?54:i==1?70:88):(i==0?59:i==1?76:94);
            tabs[i]=nav(root,TABS[i],x,w,tab==i,()->switchTab(n));
            bar.add(tabs[i]);x+=w+4;
        }
        searchButton=nav(root,"搜索",707,56,false,()->{
            a.menuChanged();
            fromHeader=true;
            globalSearch();
        });
        bar.add(searchButton);
        refreshButton=nav(root,"刷新",765,99,false,this::refresh);
        View.OnFocusChangeListener refreshStyle=refreshButton.getOnFocusChangeListener();
        refreshButton.setOnFocusChangeListener((v,f)->{refreshStyle.onFocusChange(v,f);refreshLabel();});
        bar.add(refreshButton);
        String name=account.name.trim();
        TextView avatar=nav(root,name.isEmpty()?"我":name.substring(0,name.offsetByCodePoints(0,1)),873,36,false,()->{a.menuChanged();local.hide();a.settings();});
        memberButton=avatar;
        avatar.setContentDescription("成员与设置 · "+name);
        View.OnFocusChangeListener color=(v,f)->avatar.setBackground(ui.box(f?CTA:0xff903930,f?INK:0,20));
        avatar.setOnFocusChangeListener(color);
        color.onFocusChange(avatar,false);
        avatar.setTextColor(INK);bar.add(avatar);
        if(a.station.television && a.avatarResource!=0){
            avatar.setText("");
            ImageView person=ui.put(root,new ImageView(a),876,31,30,30);
            person.setImageResource(a.avatarResource);
            person.setScaleType(ImageView.ScaleType.CENTER_CROP);
            person.setBackground(ui.box(PANEL,0,17));
            person.setClipToOutline(true);
        }
        for(int i=0;i<bar.size();i++){
            final int index=i;
            View item=bar.get(i);
            RemoteSounds.menuItem(item);
            item.setOnKeyListener((v,key,event)->{
                if(event.getAction()!=ACTION_DOWN)return false;
                if(key==KEYCODE_DPAD_LEFT||key==KEYCODE_DPAD_RIGHT){
                    focus(bar.get(Remote.move(index,key==KEYCODE_DPAD_LEFT?-1:1,bar.size())));return true;
                }
                if(key==KEYCODE_DPAD_DOWN){
                    int target=tab;
                    for(int n=0;n<tabs.length;n++)if(tabs[n]==v)target=n;
                    switchTab(target);return true;
                }
                return key==KEYCODE_DPAD_UP;
            });
        }
    }
    void home(){
        saving=false;
        cancelBrowsers();
        FrameLayout root=a.screen(this::top);
        page=root;
        header(root);
        if(tab==ONLINE)online.draw(root,true);
        else if(tab==FAVORITES)favorites.draw(root);
        else if(tab==LOCAL)local.draw(root,true);
        else {
            List<Library.Show> items=tab==CONTINUE?history():new ArrayList<>(visibleLocal());
            if(tab==FEATURED){
                featuredChanged=false;
                channels.draw(root,tab,items,featured());
                loadFeatured();
            }else if(tab==RECENT){
                channels.draw(root,tab,changes.dated(items),null);
                loadUpdates();
            }else{
                channels.draw(root,tab,items,null);
            }
        }
        Runnable subpage=a.backAction();
        a.backAction(()->{
            View current=ui.stage.findFocus();
            if(tab==CONTINUE&&channels.undoVisible()){channels.dismissUndo();return;}
            if(current==tabs[tab]){
                if(tab!=FEATURED && available(FEATURED)){switchTab(FEATURED);return;}
                TvDialog.exit(a,root,tabs[tab]);
            }else if(headerItems.contains(current))top();
            else subpage.run();
        });
    }
    boolean canHide(Library.Season season){return watches.hidden.enabled(season);}
    void cancelHold(){channels.cancelHold();}
    boolean cancelRemoval(){return tab==CONTINUE&&channels.cancelRemoval();}
    void hideHistory(Library.Season season,boolean hide,Runnable done){
        Station station=a.station;
        int page=a.request();
        a.reports.execute(()->{
            boolean ok=watches.hidden.set(season,hide);
            a.runOnUiThread(()->{
                if(a.station!=station||!a.current(page)||a.directory!=account)return;
                if(ok)done.run();
                else Toast.makeText(a,"操作未完成，请重试",Toast.LENGTH_SHORT).show();
            });
        });
    }
    TvUpdates updates(){return changes;}
    boolean awaitingUpdates(){return account.updates&&!changedLoaded;}
    boolean updatesFailed(){return updatesFailed;}
    void afterPlay(){
        changedLoaded=false;updatesFailed=false;favoritesLoaded=false;
    }
    void favoritesChanged(Library.Season season,boolean value){
        List<Library.Show> current=new ArrayList<>();
        if(value)current.add(Library.Show.online(season));
        for(Library.Show item:saved)if(!item.latest().key().equals(season.key()))current.add(item);
        saved=current;afterPlay();
    }
    boolean isFavorite(Library.Season s){
        for(Library.Show item:saved)if(item.latest().sameSeason(s))return true;
        return false;
    }
    boolean canFavorite(Library.Season s){return favoritesLoaded&&FavoriteCatalog.supported(account,s);}
    void addFavorite(Library.Season s,Runnable done){
        if(saving||!canFavorite(s)||isFavorite(s))return;
        saving=true;
        favorites.request(s,true,(rows,ok)->{
            saving=false;
            if(ok){favoritesLoaded=true;done.run();}
        });
    }
    private ChannelCatalog featured(){
        List<Library.Show> candidates=featuredLoaded?featuredPage:online.recommendations();
        return ChannelCatalog.build(visibleLocal(),watches.featuredHistory(),recommendations(candidates),
            watches.following(),changes,chart,saved,watches.hidden);
    }
    private boolean current(int gen,Station station){
        return a.current(gen)&&a.station==station&&a.directory==account&&!a.stopped;
    }
    private void redrawFeatured(){
        if(tab!=FEATURED||ui.stage.getChildCount()!=1)return;
        featuredChanged=channels.holding()||!channels.reconcile(featured());
        if(featuredChanged&&!headerItems.contains(page.findFocus())&&!channels.holding())home();
    }
    private void redrawUpdates(){
        if(tab!=RECENT||ui.stage.getChildCount()!=1)return;
        int index=headerItems.indexOf(page.findFocus());
        boolean waiting=channels.waitingForUpdates();
        home();
        if(index>=0&&(!waiting||headerItems.get(index)!=tabs[RECENT]))focus(headerItems.get(index));
    }
    private void loadUpdates(){
        if(!account.updates||changedLoaded)return;
        int gen=a.request();
        Station station=a.station;
        Station read=station.browse(4500);
        a.io.execute(()->{
            try{
                TvUpdates result=TvUpdates.read(account,read);
                a.runOnUiThread(()->{
                    if(!current(gen,station))return;
                    result.attachArtwork(account,localSeasons);
                    changedLoaded=true;updatesFailed=false;changes=result;
                    if(tab==FEATURED)redrawFeatured();
                    else if(!result.dates.isEmpty()||channels.waitingForUpdates())redrawUpdates();
                });
            }catch(Station.Denied denied){
                a.runOnUiThread(()->{if(current(gen,station))a.denied(station);});
            }catch(Exception unavailable){
                a.runOnUiThread(()->{
                    if(!current(gen,station)||tab!=RECENT||changedLoaded||!changes.dated(visibleLocal()).isEmpty())return;
                    changedLoaded=true;updatesFailed=true;
                    redrawUpdates();
                });
            }
        });
    }
    private void loadFeatured(){
        final int generation=a.request();
        final Station station=a.station;
        loadUpdates();
        if(available(FAVORITES)&&!favoritesLoaded)favorites.request(null,false,(rows,ok)->{
            if(!ok||!current(generation,station))return;
            for(Library.Show item:rows)project(item);
            saved=rows;favoritesLoaded=true;
            redrawFeatured();
        });
        if(featuredLoaded||!available(ONLINE))return;
        final String source=online.source();
        final Station read=station.browse(5000);
        feedReader=read;
        a.io.execute(()->{
            try{
                Directory.Page initial=account.page(read,source,"",1);
                Directory.Page result=initial.menu.supportsRecommend?account.recommend(read,initial.menu,1):initial;
                a.runOnUiThread(()->{
                    if(!current(generation,station)||feedReader!=read||tab!=FEATURED)return;
                    featuredLoaded=true;featuredPage=result.rows;
                    redrawFeatured();
                });
                if(!initial.menu.ranks.isEmpty()){
                    Directory.Page ranked=account.category(read,initial.menu,initial.menu.ranks.get(0),Collections.emptyMap(),1);
                    a.runOnUiThread(()->{
                        if(!current(generation,station)||feedReader!=read||tab!=FEATURED)return;
                        chart=ranked.rows;
                        for(Library.Show item:chart)project(item);
                        redrawFeatured();
                    });
                }
            }catch(Station.Denied denied){
                a.runOnUiThread(()->{if(current(generation,station)&&feedReader==read)a.denied(station);});
            }catch(Exception unavailable){
                if(BuildConfig.DEBUG)android.util.Log.w("AikanTv","推荐目录暂不可用");
            }
        });
    }
    void resumeShelf(){
        if(page==null||page.getParent()!=ui.stage||ui.stage.getChildCount()!=1)return;
        if(tab==FEATURED)loadFeatured();
        else if(tab==RECENT)loadUpdates();
    }
    void selectHistory(){fromFeatured=true;switchTab(CONTINUE);}
    void leaveHistory(){
        if(fromFeatured) switchTab(FEATURED);
        else top();
    }
    void selectOnline(){if(available(ONLINE))switchTab(ONLINE);else refresh();}
    void updated(Library.Show show){
        this.show=show;jumpToEpisode=!show.eventEpisode.isEmpty();
        load(show.updatedSeason(),false);
    }
    void discover(Library.Show item,boolean favorite){
        if(favorite)open(item,false);
        else if(!item.choices.isEmpty())openRecommendation(item);
        else if(item.latest().completed()||item.latest().number>1&&!item.latest().resumable())open(item,false);
        else start(item,true,false);
    }
    void openEpisodes(Library.Show show){
        this.show=show;
        jumpToEpisode=true;
        load(show.latest(),false);
    }
    void selectLocal(){
        if(account.local)switchTab(LOCAL);else selectOnline();
    }
    void open(Library.Show show){open(show,tab==CONTINUE&&searchView==null);}
    void open(Library.Show show,boolean resume){
        this.show=show;
        jumpToEpisode=false;
        load(show.latest(),resume);
    }
    private void load(Library.Season target,boolean resume) {
        cancelBrowsers();
        project(show);
        DetailView detail=new DetailView(this,show.forDetail(target),onlineRecent,this::returnFromDetail);
        if(jumpToEpisode)detail.focusEpisode=show.eventEpisode;
        detail.open(target,resume,jumpToEpisode);
    }
}

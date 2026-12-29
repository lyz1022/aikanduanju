package cn.aikanduanju.tv;

import android.graphics.Color;
import android.graphics.drawable.GradientDrawable;
import android.view.Gravity;
import android.view.View;
import android.widget.FrameLayout;
import android.widget.ImageView;
import android.widget.TextView;
import java.text.SimpleDateFormat;
import java.util.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;
import static cn.aikanduanju.tv.ShelfProgress.*;

// The host owns the top navigation, authorization and the sorted catalogue.
// Only slots presently visible in this channel are bound to poster requests.
final class ChannelShelf {
    private static final int DARK=0xff0e1016;
    private static final String ALL="#history";
    private static final class Band {
        final String name;
        final ArrayList<Library.Show> list=new ArrayList<>();
        boolean history;
        int column,first;
        Band(String label){name=label;}
        String key(int i){return list.get(i)==null?ALL:list.get(i).key;}
    }
    private final LibraryView host;
    private final MainActivity a;
    private final Ui ui;
    private final List<Band> bands=new ArrayList<>();
    private final Map<String,String> cursors=new HashMap<>();
    private final Map<String,Integer> starts=new HashMap<>(),columns=new HashMap<>();
    private final ShelfSelection.Order order=new ShelfSelection.Order();
    private String returnedBand="",returnedKey="";
    private final String[] remembered=new String[3];
    private final int[] previousRow=new int[3],previousTop=new int[3];
    private int tab,row,top;
    private boolean homeTouched;
    private FrameLayout body,lead,film;
    private TextView missing;
    private ImageView hero;
    private View primary;
    private final TextView[] actions=new TextView[2];
    private final View[] dayDots=new View[2];
    private final ShelfSelection.Press press=new ShelfSelection.Press();
    private final ShelfSelection.Removal removal=new ShelfSelection.Removal();
    private Runnable tick;
    private TextView holdLabel;
    private View holdBar,holdTrack;
    private final Map<String,Runnable> statuses=new HashMap<>();
    private final Map<String,Runnable> missingCovers=new HashMap<>();
    private final List<FrameLayout> historySlots=new ArrayList<>();
    private Runnable bindLead;
    private ShelfProgress.Action currentAction;
    private int restoreAction=LIST;
    boolean holding(){return press.holding();}
    boolean waitingForUpdates(){return tab==2&&primary==null&&bands.isEmpty();}
    private TextView following;
    private FrameLayout root,undo;
    private Runnable undoTimeout;
    private void addBands(ChannelCatalog catalog){
        for(Map.Entry<String,List<Library.Show>> entry:catalog.rows.entrySet()){
            Band band=new Band(entry.getKey());
            band.list.addAll(entry.getValue());
            band.history=ChannelCatalog.CONTINUE.equals(band.name);
            bands.add(band);
        }
    }
    // If the active rail has not changed, swap the other rows without moving the focus.
    boolean reconcile(ChannelCatalog feed){
        if(tab!=0||bands.isEmpty())return false;
        Band current=bands.get(row);
        List<Library.Show> next=feed.rows.get(current.name);
        if(next==null||next.size()+(current.history?1:0)!=current.list.size())return false;
        for(int i=0;i<next.size();i++)if(!current.key(i).equals(next.get(i).key))return false;
        int before=row;
        List<String> names=new ArrayList<>(feed.rows.keySet());
        if(before!=names.indexOf(current.name))return false;
        bands.clear();addBands(feed);
        bands.set(before,current);
        for(Band b:bands)if(b!=current){
            if(b.history)b.list.add(null);
            for(int n=0;n<b.list.size();n++)if(b.key(n).equals(cursors.get(memory(b))))b.column=n;
            Integer first=starts.get(memory(b));
            if(first!=null)b.first=first;
        }
        if(following!=null)following.setText(nextRow());
        if(bindLead!=null)bindLead.run();
        for(Runnable status:statuses.values())status.run();
        return true;
    }
    private String nextRow(){return row+1<bands.size()?"↓  "+bands.get(row+1).name:"";}
    private final Map<String,View> visible=new HashMap<>();

    ChannelShelf(LibraryView host){this.host=host;a=host.a;ui=host.ui;}

    void draw(FrameLayout root,int tab,List<Library.Show> items,ChannelCatalog featured){
        this.root=root;
        if(undoTimeout!=null)a.main.removeCallbacks(undoTimeout);
        undo=null;
        cancelHold();
        if(this.tab!=tab){order.clear();restoreAction=LIST;}
        this.tab=tab;
        hero=null;film=null;missing=null;
        if(tab!=2&&(tab==0?!featured.rows.isEmpty():!items.isEmpty())){
            // Extend the still under the host's navigation without intercepting its focus.
            FrameLayout visual=ui.backdrop(root);
            missing=ui.label(visual,"",560,93,303,173,108,0x24ffffff,true);
            missing.setGravity(Gravity.CENTER);
            if(tab==1)film=new FrameLayout(a);
            hero=ui.shelfArtwork(visual,tab==1,false,film);
        }
        body=ui.put(root,new FrameLayout(a),0,75,960,465);
        if(tab==2&&!items.isEmpty())body.setBackgroundColor(DARK);
        if(tab==1)host.backAction(()->{
            View current=ui.stage.findFocus();
            if(current!=null&&Arrays.asList(actions).contains(current))enter();
            else host.leaveHistory();
        });
        bands.clear();
        Map<String,Band> byName=new LinkedHashMap<>();
        SimpleDateFormat day=TvUpdates.siteDay();
        Calendar cal=Calendar.getInstance(day.getTimeZone());
        String today=day.format(cal.getTime());
        cal.add(Calendar.DATE,-1);
        String yesterday=day.format(cal.getTime());
        if(tab==0){
            addBands(featured);
        }else{
            if(tab==2&&!host.updates().personal.isEmpty()){
                Band personal=new Band(ChannelCatalog.TRACKED);
                personal.list.addAll(host.updates().personal);
                bands.add(personal);
            }
            for(Library.Show show:items){
                String title="接着看";
                if(tab==2){
                    String date=show.eventDate.isEmpty()?day.format(new Date(show.latestUpdate())):show.eventDate;
                    title=(today.equals(date)?"今天  ":yesterday.equals(date)?"昨天  ":"")+
                        (date.startsWith(today.substring(0,4))?"":date.substring(0,4)+" 年 ")+
                        Integer.parseInt(date.substring(5,7))+" 月 "+Integer.parseInt(date.substring(8))+" 日";
                }
                Band band=byName.get(title);
                if(band==null){band=new Band(title);band.history=tab==1;byName.put(title,band);}
                band.list.add(show);
            }
            bands.addAll(byName.values());
        }
        row=Remote.move(previousRow[tab],0,bands.size());
        for(int r=0;r<bands.size();r++){
            Band band=bands.get(r);
            String name=memory(band);
            if(name.equals(returnedBand))order.restore(band.list);
            Integer start=starts.get(name),column=columns.get(name);
            band.first=start==null?0:start;
            if(column!=null)band.column=Math.min(column,band.list.size()-1);
            if(tab==0&&band.history)band.list.add(null);
            for(int i=0;i<band.list.size();i++)if(band.key(i).equals(cursors.get(name)))band.column=i;
        }
        // Until the first interaction, a verified personal update can replace
        // the initial local suggestion. Never move an already chosen item.
        if(tab==0&&!homeTouched){
            row=0;
            if(!bands.isEmpty())bands.get(0).column=0;
        }else for(int r=0;r<bands.size();r++){
            Band band=bands.get(r);
            for(int i=0;i<band.list.size();i++)if(band.key(i).equals(remembered[tab])&&
                    (tab!=2||r==previousRow[tab]||memory(band).equals(returnedBand))){band.column=i;row=r;}
        }
        top=Math.max(0,Math.min(Math.max(row-1,Math.min(previousTop[tab],row)),bands.size()-2));
        render();
    }
    private String memory(Band band){return tab+"\n"+band.name;}
    private void remember(){
        Band band=bands.get(row);
        previousRow[tab]=row;
        previousTop[tab]=top;
        remembered[tab]=band.key(band.column);
        cursors.put(memory(band),remembered[tab]);
        starts.put(memory(band),band.first);
        columns.put(memory(band),band.column);
    }
    private void rememberVisit(Band band,int action){
        remember();
        order.save(band.list);
        returnedBand=memory(band);
        returnedKey=band.key(band.column);
        restoreAction=action;
    }
    private void hydrate(){
        if(bands.isEmpty()){host.hydrate(null,null);return;}
        Band band=bands.get(row);
        Library.Show show=band.list.get(band.column);
        if(show==null||tab==2||"最近更新".equals(band.name)){host.hydrate(null,null);return;}
        View target=primary;
        host.hydrate(show,()->{
            if(primary!=target||!target.isAttachedToWindow()||band.list.get(band.column)!=show)return;
            Runnable cover=missingCovers.get(show.key);
            if(cover!=null)cover.run();
            if(bindLead!=null)bindLead.run();
            Runnable update=statuses.get(show.key);
            if(update!=null)update.run();
        });
    }
    void enter(){
        // Clicking a channel puts Android in touch mode. Anchor the next D-pad press to this row.
        if(primary!=null&&primary.isInTouchMode())primary.requestFocusFromTouch();
        else Ui.focus(primary);
        hydrate();
        if(tab==1&&film!=null&&!bands.isEmpty()){
            Band list=bands.get(0);
            Library.Show selected=list.list.get(list.column);
            a.preview.select(film,primary,selected,()->host.continuation(selected));
        }
    }
    private void render(){
        cancelHold();
        a.posters.clearRequests();
        if(tab==1)a.preview.stop();
        counter=null;following=null;bindLead=null;currentAction=null;
        statuses.clear();missingCovers.clear();visible.clear();historySlots.clear();Arrays.fill(actions,null);
        body.removeAllViews();Arrays.fill(dayDots,null);
        if(bands.isEmpty()){
            if(tab==2){
                if(host.awaitingUpdates()){
                    ui.status(body,"正在查看更新…",52,55,400,true);
                    primary=null;host.top();return;
                }
                boolean failed=host.updatesFailed();
                boolean local=host.account.local&&!host.visibleLocal().isEmpty();
                boolean online=!host.account.sources.isEmpty();
                primary=ui.emptyShelf(ui.backdrop(root),body,R.drawable.update_calendar,
                    failed?"暂时无法查看更新":"最近没有更新",
                    failed?"请检查网络连接后重试。":host.account.local?"有新剧入库或剧集更新时，会出现在这里。":"追看的短剧有新集时，会出现在这里。",
                    failed?"重新读取":local?"去本地片库":online?"去在线观看":"刷新",
                    failed?host::refresh:local?host::selectLocal:online?host::selectOnline:host::refresh);
            }else{
                boolean refresh=host.account.sources.isEmpty()&&(tab==0||!host.account.local);
                String label=refresh?"刷新":tab==0?"搜索":!host.account.local?"去在线观看":"本地片库";
                primary=ui.emptyShelf(ui.backdrop(root),body,R.drawable.empty_screen,
                    tab==1?"还没有观看记录":"暂无剧目",
                    tab==1?"看过的短剧会在这里等你继续观看。":"有新内容时，可在这里找到喜欢的短剧。",
                    label,refresh?host::refresh:tab==0?host::globalSearch:host.account.local?host::selectLocal:host::selectOnline);
            }
            primary.setOnKeyListener((v,k,e)->{
                if(k==KEYCODE_DPAD_UP){if(e.getAction()==ACTION_DOWN)host.top();return true;}
                return k==KEYCODE_DPAD_DOWN||k==KEYCODE_DPAD_LEFT||k==KEYCODE_DPAD_RIGHT;
            });
            enter();return;
        }
        lead=ui.put(body,new FrameLayout(a),0,0,960,465);
        if(tab==1)history();
        else if(tab==0)strip(row,193);
        else {
            ui.label(body,"最近更新",52,5,150,35,23,INK,true);
            if(top+1<bands.size())ui.put(body,new View(a),57,VisualSpec.RECENT_TOP+15,1,VisualSpec.RECENT_STEP).setBackgroundColor(0x30ffffff);
            for(int i=top;i<Math.min(bands.size(),top+2);i++)
                updatesRow(i,VisualSpec.RECENT_TOP+(i-top)*VisualSpec.RECENT_STEP);
        }
        select(row,bands.get(row).column);
    }
    private void select(int r,int c){
        Band b=bands.get(r);
        b.column=c;row=r;
        View v=visible.get(r+"\n"+b.key(c));
        if(v==null&&tab==1){
            // Keep the focused row attached during key repeats across a page boundary.
            // Replacing the whole layout lets Android transfer the next key to the header.
            press.cancel();a.preview.stop();a.posters.clearRequests();
            statuses.clear();missingCovers.clear();visible.clear();
            bindHistoryRows(b);
            v=visible.get(r+"\n"+b.key(c));
        }
        if(v==null){
            if(row<top)top=row;
            if(row>=top+2)top=row-1;
            render();return;
        }
        remember();primary=v;
        if(tab==0&&counter!=null)counter.setText(a.getString(R.string.tv_counter,c+1,b.list.size()));
        updateLead();
        int requested=restoreAction;restoreAction=LIST;
        if(tab==1&&returnedKey.equals(b.key(c))&&currentAction.visible(requested)){
            focus(actions[requested]);hydrate();
        }else enter();
    }
    private static int start(Band b,int max){
        return b.first=Math.max(0,Math.min(Math.min(b.column,b.list.size()-max),Math.max(b.first,b.column-max+1)));
    }
    private String source(Library.Season s){
        String label=host.account.sources.get(s.source);
        return label!=null?label:s.online?"在线观看":"本地片库";
    }
    static String time(long ms){
        return ChannelCatalog.watchTime(ms);
    }
    private static Library.Season representative(Band band,Library.Show show){
        return band.name.contains("月 ")&&show.eventLabel.isEmpty()?show.updatedSeason():show.latest();
    }
    private void shade(FrameLayout frame,int x,int y,int w,int h,GradientDrawable.Orientation direction,int... colors){
        ui.put(frame,new View(a),x,y,w,h).setBackground(new GradientDrawable(direction,colors));
    }
    private ImageView image(FrameLayout frame,int x,int y,int w,int h,int radius){
        ImageView image=ui.put(frame,new ImageView(a),x,y,w,h);
        image.setBackground(ui.box(Color.TRANSPARENT,0,radius));
        image.setClipToOutline(true);
        return image;
    }
    private void backdrop(Library.Show show,Library.Season selected){
        String name=show.title;
        missing.setText(name.isEmpty()?"":name.substring(0,name.offsetByCodePoints(0,1)));
        a.posters.art(hero,a.station,selected,true,missing);
    }
    private void updateLead(){
        Band b=bands.get(row);Library.Show show=b.list.get(b.column);
        if(tab==1)a.preview.stop();
        lead.removeAllViews();bindLead=null;
        if(show==null){
            if(hero!=null){a.posters.cancel(hero);hero.setImageDrawable(null);missing.setText("");}
            ui.label(lead,"接着看",52,34,455,27,16,MUTED,false);
            ui.label(lead,"全部记录",52,65,514,82,42,INK,true);
            ui.label(lead,"查看观看进度、选集或打开详情",52,156,520,28,18,INK,true);return;
        }
        Library.Season s=representative(b,show);
        if(tab==2){
            for(int i=0;i<dayDots.length;i++)if(dayDots[i]!=null)
                dayDots[i].setBackground(ui.box(top+i==row?ACCENT:0xffaaafbe,0,6));
            String label=ChannelCatalog.updateLabel(show,s);
            String summary=show.title+(label.isEmpty()||TvUpdates.admission(show)?"":"    ·    "+label)+"    ·    "+source(s);
            TextView title=ui.headline(lead,summary,206,2,702,42,17);
            title.setTextColor(MUTED);
            title.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);return;
        }
        backdrop(show,s);
        if(tab==1){
            TextView title=ui.heroTitle(lead,show.title,466,211,442,84,35);
            title.setGravity(Gravity.START|Gravity.BOTTOM);
            TextView where=ui.label(lead,"",467,303,441,29,17,INK,true);
            TextView count=ui.label(lead,"",467,335,441,24,15,MUTED,false);
            WatchBar bar=new WatchBar(ui,lead,467,369,325,s);
            holdLabel=null;holdBar=null;holdTrack=null;
            if(host.canHide(s)){
                holdLabel=ui.label(lead,"长按确定移除",735,388,147,25,15,MUTED,false);
                holdLabel.setGravity(Gravity.CENTER);
                holdTrack=ui.put(lead,new View(a),744,417,129,5);
                holdTrack.setBackground(ui.box(0x55ffffff,0,3));
                holdTrack.setVisibility(View.INVISIBLE);
                holdBar=ui.put(lead,new View(a),744,417,129,5);
                holdBar.setBackground(ui.box(ACCENT,0,3));
                holdBar.setPivotX(0);holdBar.setScaleX(0);
            }
            bindLead=()->{
                String duration=s.resumable()&&s.resumeDurationMs>0?" / "+time(s.resumeDurationMs):"";
                String at=position(s);
                where.setText(at.isEmpty()?season(s):at+duration);
                count.setText(join(total(show,s,host.knownTotal(s)),source(s)));
                bar.bind(s);
                actionLayout(action(s,host.continuation(show)));
            };
        }else{
            LinkedHashSet<String> tags=new LinkedHashSet<>();
            if(!s.kind.isEmpty())tags.add(s.kind);
            for(String tag:s.tags)if(tags.size()<3)tags.add(tag);
            String type=tags.isEmpty()?"":"    /    "+android.text.TextUtils.join(" · ",tags);
            ui.label(lead,source(s)+type,52,11,505,23,15,0xffffe5c5,true);
            ui.heroTitle(lead,show.title,51,37,508,66,38);
            TextView meta=ui.label(lead,"",52,105,545,26,17,INK,true);
            TextView summaryLine=b.history?null:ui.label(lead,s.description,52,133,498,22,14,MUTED,false);
            boolean noCover=s.poster.isEmpty()&&s.wide.isEmpty();
            TextView play=ui.label(lead,"",52,158,260,30,16,ACCENT,true);
            TextView secondary=ui.label(lead,"",229,158,274,30,14,MUTED,false);
            bindLead=()->{
                String state=summary(show,s,host.knownTotal(s));
                Library.Show change=host.updates().unseen.get(s.key());
                if(change!=null)state=join(change.eventLabel,state);
                meta.setText(state);
                if(summaryLine!=null)summaryLine.setText(s.description);
                if(noCover&&(!s.poster.isEmpty()||!s.wide.isEmpty()))backdrop(show,s);
                String start=host.recommendationAction(show);
                String verb=b.history?action(s,host.continuation(show)).title():
                    !show.eventLabel.isEmpty()?"查看更新":!start.isEmpty()?start:
                    ChannelCatalog.FAVORITES.equals(b.name)?"查看详情":s.resumable()?"▶  继续观看":
                    s.completed()||s.number>1?"查看详情":"▶  立即播放";
                play.setText(verb);
                secondary.setTranslationX(verb.length()>10?ui.u(95):0);
                secondary.setText(!b.history&&host.canFavorite(s)&&!host.isFavorite(s)&&show.eventLabel.isEmpty()
                    ?"长按确定收藏":b.history||!ChannelCatalog.FAVORITES.equals(b.name)?"长按确定查看详情":"");
            };
        }
        bindLead.run();
        if(tab==1){
            for(Runnable status:statuses.values())status.run();
        }else{
            Runnable status=statuses.get(show.key);
            if(status!=null)status.run();
        }
    }
    private void updatesRow(int r,int y){
        Band band=bands.get(r);
        int count=band.list.size(),first=start(band,6),end=Math.min(first+6,count);
        int admissions=TvUpdates.admissions(band.list);
        String[] date=band.name.split("  ",2);
        boolean tracked=ChannelCatalog.TRACKED.equals(band.name);
        dayDots[r-top]=ui.put(body,new View(a),52,y+11,11,11);
        int year=date[0].indexOf(" 年 ");
        String day=year<0?date[0]:date[0].substring(year+3);
        ui.label(body,day,74,y,119,33,tracked?15:date.length>1?23:17,INK,true);
        int next=y+37;
        if(date.length>1||year>=0){
            String detail=date.length>1?date[1]:date[0].substring(0,year+2);
            ui.label(body,detail,75,next,115,23,14,MUTED,false);
            next+=29;
        }
        if(admissions>0){
            ui.label(body,a.getString(R.string.tv_admission_count,admissions),75,next,116,23,14,0xffffc5ad,false);
            next+=26;
        }
        String range=(count>6?(first+1)+"–"+end+" / ":"")+count+" 项";
        ui.label(body,range,75,next,118,23,14,MUTED,false);
        boolean side=count<=3;
        int w=104,h=VisualSpec.RECENT_HEIGHT;
        for(int i=first;i<end;i++){
            Library.Show show=band.list.get(i);
            host.project(show);
            Library.Season season=representative(band,show);
            int slot=side?724/count:121,x=197+(i-first)*slot;
            FrameLayout card=ui.put(body,new FrameLayout(a),x,y,w,h);
            ui.posterCard(card);
            TextView placeholder=ui.label(card,show.title,7,5,w-14,h-10,15,INK,true);
            placeholder.setGravity(Gravity.CENTER);placeholder.setMaxLines(4);
            ImageView picture=image(card,0,0,w,h,6);
            String cover=season.artwork();
            a.posters.bind(picture,a.station,cover.isEmpty()?season.wide:cover,placeholder,show.eventCover);
            String change=ChannelCatalog.updateLabel(show,season);
            boolean entry=TvUpdates.admission(show);
            TextView name;
            if(side){
                int left=x+w+15,space=slot-w-30;
                ui.label(body,source(season),left,y+10,space,24,14,MUTED,false);
                name=ui.headline(body,show.title,left,y+37,space,64,count==1?25:19);
                if(!entry)ui.label(body,change,left,y+109,space,25,15,0xffffc5ad,false);
            }else{
                boolean note=!entry&&!change.isEmpty()&&(!show.eventLabel.isEmpty()||admissions==0);
                name=ui.label(body,show.title,x,y+h+7,w,note?20:39,14,INK,true);
                name.setGravity(Gravity.START|Gravity.TOP);
                if(note){
                    String shortLabel=show.eventLabel.isEmpty()&&season.ready>0
                        ?a.getString(R.string.tv_existing_episodes,season.ready):change;
                    ui.label(body,shortLabel,x,y+h+26,w+4,19,14,MUTED,false);
                }else name.setMaxLines(2);
            }
            focusRing(card,name);
            bind(card,r,i);
            card.setContentDescription(show.title+(change.isEmpty()?"":" · "+change)+" · "+source(season));
        }
    }
    private void focusRing(FrameLayout card,TextView label){
        card.setOnFocusChangeListener((v,active)->{
            ui.focusCard(card,active);
            if(label!=null)label.setTextColor(active?INK:MUTED);
            if(!active)press.cancel();
        });
    }
    private void strip(int r,int y){
        Band band=bands.get(r);
        int max=VisualSpec.RAIL_COUNT,gap=VisualSpec.RAIL_GAP,w=VisualSpec.RAIL_WIDTH;
        int h=VisualSpec.RAIL_HEIGHT;
        int first=start(band,max),end=Math.min(first+max,band.list.size());
        ui.label(body,band.name,52,y,462,26,22,INK,true);
        counter=ui.label(body,"",738,y,170,25,15,MUTED,false);
        counter.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        counter.setShadowLayer(ui.u(3),0,ui.u(1),BG);
        counter.setText(a.getString(R.string.tv_counter,band.column+1,band.list.size()));
        following=ui.label(body,nextRow(),52,y+215,490,27,15,MUTED,true);
        for(int i=first;i<end;i++){
            int x=VisualSpec.RAIL_X+(i-first)*(w+gap),cy=y+38;
            Library.Show show=band.list.get(i);
            FrameLayout card=ui.put(body,new FrameLayout(a),x,cy,w,h);
            ui.posterCard(card);
            TextView caption=null;
            if(show==null){
                TextView text=ui.label(card,"全部记录 ›",2,0,w-4,h,16,INK,true);text.setGravity(Gravity.CENTER);
            }else{
                host.project(show);
                Library.Season season=representative(band,show);
                TextView placeholder=ui.label(card,show.title,7,3,w-14,h-6,15,INK,true);
                placeholder.setGravity(Gravity.CENTER);placeholder.setMaxLines(3);
                ImageView picture=image(card,0,0,w,h,VisualSpec.CARD_RADIUS);
                a.posters.bind(picture,a.station,season.artwork().isEmpty()?season.wide:season.artwork(),placeholder);
                if(season.poster.isEmpty())missingCovers.put(show.key,()->{
                    if(!season.poster.isEmpty()&&picture.isAttachedToWindow())
                        a.posters.bind(picture,a.station,season.poster,placeholder);
                });
                caption=ui.label(body,show.title,x,cy+h+5,w,23,14,MUTED,false);
                if(season.mature){
                    TextView badge=ui.label(card,"18+",w-39,5,34,19,12,INK,true);
                    badge.setBackground(ui.box(0xcc902721,0,4));badge.setGravity(Gravity.CENTER);
                }
                if(show.seasons.size()>1||season.number>1||season.online)
                    ui.seasonBadge(card,season,w);
                if(band.history){
                    TextView changed=ui.label(card,"更新",w-42,6,36,20,12,INK,true);
                    changed.setGravity(Gravity.CENTER);changed.setBackground(ui.box(CTA,0,4));
                    shade(card,0,h-53,w,53,GradientDrawable.Orientation.TOP_BOTTOM,0x00090b0f,0xbe090b0f,0xf0090b0f);
                    TextView status=ui.label(card,"",6,h-30,w-12,24,14,INK,true);
                    WatchBar bar=new WatchBar(ui,card,0,h-3,w,season);
                    Runnable update=()->{
                        changed.setVisibility(host.updates().unseen.containsKey(season.key())?View.VISIBLE:View.GONE);
                        status.setText(ChannelCatalog.cardProgress(season));
                        status.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,ui.u(14));
                        float pixels=status.getPaint().measureText(status.getText().toString());
                        if(pixels>ui.u(w-12)){
                            if(pixels*12>ui.u(w-12)*14)status.setText(ChannelCatalog.episodeLabel(season));
                            else status.setTextSize(android.util.TypedValue.COMPLEX_UNIT_PX,
                                (float)Math.floor(status.getTextSize()*ui.u(w-12)/pixels));
                        }
                        bar.bind(season);
                    };
                    statuses.put(show.key,update);update.run();
                }
            }
            focusRing(card,caption);
            bind(card,r,i);
        }
    }
    private TextView counter;
    private void styleActions(int focus){
        for(int i=0;i<actions.length;i++){
            TextView action=actions[i];
            if(action==null)continue;
            boolean hot=i==focus;
            action.setBackground(ui.box(hot?INK:0xbb30333c,0,21));
            action.setTextColor(hot?DARK:INK);
            float scale=hot&&!ui.reducedMotion()?1.04f:1f;
            action.setScaleX(scale);action.setScaleY(scale);
        }
    }
    private void actionLayout(ShelfProgress.Action action){
        currentAction=action;
        for(int i=0;i<actions.length;i++){
            if(!action.visible(i)&&actions[i].hasFocus())focus(primary);
            actions[i].setVisibility(action.visible(i)?View.VISIBLE:View.GONE);
        }
        actions[DETAILS].setTranslationX(action.pick?0:-ui.u(126));
    }
    private void bindHistoryRows(Band b){
        int start=start(b,5);
        for(int i=start;i<Math.min(start+5,b.list.size());i++){
            Library.Show show=b.list.get(i);
            Library.Season s=show.latest();
            FrameLayout entry=historySlots.get(i-start);
            entry.removeAllViews();
            ImageView cover=image(entry,7,6,39,54,4);
            a.posters.bind(cover,a.station,s.poster.isEmpty()?s.wide:s.poster);
            if(s.poster.isEmpty()&&s.wide.isEmpty())missingCovers.put(show.key,()->{
                if(!cover.isAttachedToWindow()||s.poster.isEmpty()&&s.wide.isEmpty())return;
                a.posters.bind(cover,a.station,s.poster.isEmpty()?s.wide:s.poster);
                if(b.list.get(b.column)==show)backdrop(show,s);
            });
            TextView name=ui.label(entry,show.title,58,6,302,26,17,INK,true);
            TextView pos=ui.label(entry,"",58,33,179,23,14,MUTED,false);
            TextView action=ui.label(entry,"",239,33,120,23,14,MUTED,true);
            action.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
            int n=i;
            Runnable style=()->{
                boolean chosen=n==b.column,f=entry.hasFocus();
                entry.setBackground(ui.box(f?INK:chosen?0x1affffff:0,chosen&&!f?0x99ffffff:0,8));
                name.setTextColor(f?DARK:INK);
                String at=position(s);
                pos.setText(at.isEmpty()?source(s):at);pos.setTextColor(f?0xff4c5264:MUTED);
                action.setText(chosen&&currentAction!=null?currentAction.title():
                    at.isEmpty()?"":source(s));
                action.setTextColor(f?CTA:chosen?ACCENT:MUTED);
                entry.setContentDescription(show.title+" "+pos.getText()+" "+action.getText());
            };
            statuses.put(show.key,style);
            entry.setOnFocusChangeListener((v,f)->{
                style.run();
                if(f)styleActions(-1);
                else {cancelHold();if(v==primary)a.preview.stop();}
            });
            bind(entry,0,i);
            style.run();
        }
    }
    private void history(){
        Band b=bands.get(0);
        ui.label(body,"接着看",50,11,345,34,23,INK,true);
        for(int i=0;i<Math.min(5,b.list.size());i++)
            historySlots.add(ui.put(body,new FrameLayout(a),50,53+i*72,371,66));
        bindHistoryRows(b);
        for(int i=0;i<actions.length;i++){
            int n=i;
            TextView button=ui.button(body,n==PICK?"选集":"详情",467+n*126,391,111,40,false,()->{
                a.preview.stop();
                Library.Show show=b.list.get(b.column);
                rememberVisit(b,n);
                if(n==PICK)host.openEpisodes(show);else host.open(show,false);
            });
            actions[i]=button;
            button.setOnFocusChangeListener((view,active)->{
                if(active)a.preview.stop();
                styleActions(active?n:LIST);
            });
            button.setOnKeyListener((v,key,e)->{
                if(key<KEYCODE_DPAD_UP||key>KEYCODE_DPAD_RIGHT)return false;
                if(e.getAction()!=ACTION_DOWN)return true;
                if(key==KEYCODE_DPAD_UP||key==KEYCODE_DPAD_DOWN){
                    int next=Remote.move(b.column,key==KEYCODE_DPAD_UP?-1:1,b.list.size());
                    if(next!=b.column)select(0,next);
                }else{
                    int next=currentAction.move(n,key==KEYCODE_DPAD_LEFT?-1:1);
                    if(next==LIST)enter();else focus(actions[next]);
                }
                return true;
            });
        }
        styleActions(LIST);
    }
    private void activate(int r,int c,boolean details){
        if(tab==0)homeTouched=true;
        if(tab==1)a.preview.stop();
        Band b=bands.get(r);row=r;b.column=c;rememberVisit(b,LIST);
        Library.Show show=b.list.get(c);
        if(show==null)host.selectHistory();
        else if(details&&!show.eventLabel.isEmpty())host.open(show,false);
        else if(tab==2||!show.eventLabel.isEmpty())host.updated(show);
        else if(details&&!b.history&&host.canFavorite(show.latest())&&!host.isFavorite(show.latest()))
            host.addFavorite(show.latest(),()->{if(bindLead!=null)bindLead.run();});
        else if(details)host.open(show,false);
        else if(tab==1&&!currentAction.details)host.open(show,false);
        else if(tab==0&&!b.history)host.discover(show,ChannelCatalog.FAVORITES.equals(b.name));
        else host.open(show,b.history);
    }
    void cancelHold(){
        press.cancel();
        if(holdBar!=null&&tick!=null)holdBar.removeCallbacks(tick);
        if(tick!=null)a.main.removeCallbacks(tick);
        tick=null;removal.cancel();
        if(holdLabel!=null&&holdTrack.getVisibility()==View.VISIBLE){
            holdLabel.setText("长按确定移除");holdLabel.setTextColor(MUTED);
            holdBar.setScaleX(0);holdTrack.setVisibility(View.INVISIBLE);
        }
    }
    boolean cancelRemoval(){
        if(!removal.active())return false;
        cancelHold();return true;
    }
    private void remove(Library.Season point){
        cancelHold();a.preview.stop();
        host.hideHistory(point,true,()->{
            host.repaint();
            offerUndo(point);
        });
    }
    private void beginRemoval(View tile,Library.Show item,int key,long time){
        cancelHold();
        if(tile!=primary||!tile.hasFocus()||holdLabel==null)return;
        Library.Season point=item.latest().copy();
        int screen=a.request();
        removal.start(key,time);
        tick=new Runnable(){
            @Override public void run(){
                if(tick!=this)return;
                if(!a.current(screen)||a.directory!=host.account||tab!=1||a.stopped||
                        !tile.hasWindowFocus()||!tile.isShown()||!tile.hasFocus()||tile!=primary||
                        !point.sameSeason(item.latest())||point.lastPlayed!=item.latest().lastPlayed){
                    cancelHold();return;
                }
                long now=android.os.SystemClock.uptimeMillis();
                if(holdTrack.getVisibility()!=View.VISIBLE){
                    holdTrack.setVisibility(View.VISIBLE);
                    holdLabel.setText("松开取消移除");holdLabel.setTextColor(INK);
                }
                holdBar.setScaleX(removal.fraction(now));
                if(removal.due(now)){
                    a.consumeUntilRelease(key);
                    remove(point);
                }else holdBar.postOnAnimation(this);
            }
        };
        a.main.postAtTime(tick,time+ShelfSelection.Removal.START);
    }
    boolean undoVisible(){return undo!=null&&undo.isAttachedToWindow();}
    void dismissUndo(){
        if(undo==null)return;
        a.main.removeCallbacks(undoTimeout);
        boolean hadFocus=undo.hasFocus();
        root.removeView(undo);undo=null;
        if(hadFocus)enter();
    }
    private void offerUndo(Library.Season point){
        a.preview.stop();
        undo=ui.put(root,new FrameLayout(a),596,81,314,58);
        undo.setBackground(ui.box(0xf321232d,0,10));
        ui.label(undo,"已从接着看移除",18,11,182,36,16,INK,true);
        TextView restore=ui.button(undo,"撤销",210,11,86,36,true,()->{
            dismissUndo();
            host.hideHistory(point,false,host::repaint);
        });
        restore.setOnKeyListener((v,k,e)->{
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            if(e.getAction()==ACTION_DOWN)dismissUndo();return true;
        });
        focus(restore);
        FrameLayout window=undo;
        undoTimeout=()->{if(undo==window&&undoVisible())dismissUndo();};
        a.main.postDelayed(undoTimeout,5000);
    }
    private void bind(FrameLayout tile,int r,int c){
        Band band=bands.get(r);
        Library.Show show=band.list.get(c);
        visible.put(r+"\n"+band.key(c),tile);
        tile.setFocusable(true);
        tile.setContentDescription(show==null?"全部记录":show.title+" · "+source(show.latest()));
        tile.setOnClickListener(v->activate(r,c,false));
        remoteKeys(tile,(v,key,event)->{
            boolean down=event.getAction()==ACTION_DOWN;
            if(tab==0&&down)homeTouched=true;
            if(event.isCanceled()){cancelHold();return true;}
            if(key==KEYCODE_DPAD_CENTER||key==KEYCODE_ENTER||key==KEYCODE_NUMPAD_ENTER||key==KEYCODE_SPACE){
                if(tab==1&&show!=null&&host.canHide(show.latest())){
                    if(down){
                        if(event.getRepeatCount()==0)beginRemoval(v,show,key,event.getEventTime());
                    }else if(removal.active()){
                        int action=removal.release(key,event.getEventTime());
                        cancelHold();
                        if(v==primary&&v.hasFocus()&&v.hasWindowFocus()&&!a.stopped){
                            if(action==ShelfSelection.Removal.PLAY)activate(r,c,false);
                            if(action==ShelfSelection.Removal.HIDE)remove(show.latest().copy());
                        }
                    }
                    return true;
                }
                if(down){
                    if(event.getRepeatCount()==0)press.down(key,event.getEventTime(),show!=null&&(band.history||tab==0));
                    if(event.isLongPress())press.repeat(key);
                }else{
                    int gesture=press.up(key,event.getEventTime());
                    if(gesture!=ShelfSelection.Press.NONE&&v.hasFocus())activate(r,c,gesture==ShelfSelection.Press.LONG);
                }
                return true;
            }
            boolean up=key==KEYCODE_DPAD_UP,dn=key==KEYCODE_DPAD_DOWN;
            boolean left=key==KEYCODE_DPAD_LEFT,right=key==KEYCODE_DPAD_RIGHT;
            boolean page=key==KEYCODE_PAGE_UP||key==KEYCODE_PAGE_DOWN;
            if(!up&&!dn&&!left&&!right&&!page)return false;
            if(!down)return true;
            cancelHold();
            int d=up||left||key==KEYCODE_PAGE_UP?-1:1;
            if(tab==1){
                if(right){
                    int target=currentAction.move(LIST,1);
                    if(target!=LIST)focus(actions[target]);
                }
                else if(up&&c==0)host.top();
                else if(!left){
                    int next=Remote.move(c,page?d*5:d,band.list.size());
                    if(next!=c)select(0,next);
                }
            }else if(left||right){
                int n=Remote.move(c,d,band.list.size());
                if(n!=c)select(r,n);
            }else if(up&&r==0)host.top();
            else if(r+d>=0&&r+d<bands.size()){
                Band next=bands.get(r+d);
                select(r+d,cursors.containsKey(memory(next))?next.column:Math.min(c,next.list.size()-1));
            }
            return true;
        });
    }
}

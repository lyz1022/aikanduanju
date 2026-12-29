package cn.aikanduanju.tv;

import android.text.*;
import android.view.*;
import android.view.inputmethod.EditorInfo;
import android.view.inputmethod.InputMethodManager;
import android.widget.*;
import java.util.*;
import static android.view.KeyEvent.*;
import static cn.aikanduanju.tv.Ui.*;
import static cn.aikanduanju.tv.SearchSession.*;

// The keyboard stays in place while a scope changes or its results arrive.
final class SearchShelf {
    private static final String LETTERS="ABCDEFGHIJKLMNOPQRSTUVWXYZ1234567890";
    private static final int SIZE=6, SCOPES=8;
    private final LibraryView host;
    private final MainActivity a;
    private final Ui ui;
    private final LocalTitleSearch localSearch;
    private final List<View> rightKeys=new ArrayList<>(),tabs=new ArrayList<>();
    private final View[] letters=new View[36], actions=new View[3];
    private final Map<String,List<Library.Show>> charts=new HashMap<>();
    private FrameLayout bar,right;
    private final FrameLayout[] resultRows=new FrameLayout[SIZE];
    private EditText input;
    private TextView counter,scope;
    private View submit,clear,clearRecent,currentTab;
    private SearchSession session;
    private volatile Station read;
    private String draft="";
    private List<Library.Show> favorites;
    private boolean readingFavorites,favoritesFailed;
    private int version;

    SearchShelf(LibraryView host){
        this.host=host;a=host.a;ui=host.ui;
        localSearch=LocalTitleSearch.load(a.getAssets());
    }
    private String id(){return session.scope();}
    private String word(){return session.term();}
    private Page page(){return session.page();}
    private String label(String id){
        switch(id){
            case LOCAL:return "本地片库";
            case FAVORITES:return "我的收藏";
            case HISTORY:return "接着看";
            case CHOOSE:return "选择平台";
            default:return host.account.sources.get(id);
        }
    }
    private boolean valid(){
        return a.directory==host.account&&a.station!=null&&SearchSession.allowed(host.account,id());
    }
    private void start(String source,boolean global){
        session=new SearchSession(host.account,source,global);
        if(session.tabs().isEmpty()||!global&&!session.online()){host.exitSearch();return;}
        form(false);
    }
    void show(String source){start(source,false);}
    void showGlobal(String source){start(source,true);}
    void cancel(){
        version++;
        if(session!=null)session.cancel();
        readingFavorites=false;
        if(read!=null)read.cancel();
        read=null;
    }
    private void leave(){
        cancel();a.dismissKeyboard(input);draft="";
        session.submit("");favorites=null;charts.clear();host.exitSearch();
    }
    private void back(){
        if(session.busy()||page().failed!=null){
            cancel();page().failed=null;
            render(page().loaded);
            if(!page().loaded)focus(input);
            return;
        }
        if(right.hasFocus()||bar.hasFocus()){focus(input);return;}
        leave();
    }
    private void ime(){
        focus(input);
        InputMethodManager keyboard=a.getSystemService(InputMethodManager.class);
        if(keyboard!=null)keyboard.showSoftInput(input,InputMethodManager.SHOW_IMPLICIT);
    }
    private interface Arrow{void go(int key);}
    private void edges(View target,Arrow fn){
        target.setOnKeyListener((v,k,e)->{
            if(e.getAction()!=ACTION_DOWN)return false;
            if(target==submit&&pageKey(k))return true;
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            fn.go(k);return true;
        });
    }
    private void goRight(){
        a.dismissKeyboard(input);
        focus(rightKeys.isEmpty()?currentTab:rightKeys.get(rightIndex()));
    }
    private int rightIndex(){
        Page page=page();
        if(page.failed!=null||session.busy()||readingFavorites||favoritesFailed&&FAVORITES.equals(id()))return 0;
        if(!page.rows.isEmpty())return page.index%SIZE;
        if(page.emptyDirection<0)return 1;
        return page.emptyDirection>0?rightKeys.size()-1:0;
    }
    private void chooseScope(){choose(false);}
    private void choose(boolean platforms){
        List<String> ids=platforms?session.platforms():session.choices();
        if(ids.isEmpty())return;
        int origin=rightKeys.indexOf(a.getCurrentFocus());
        if(bar.hasFocus())origin=-2;
        a.dismissKeyboard(input);cancel();
        pick(ids,Math.max(0,ids.indexOf(id())),origin,new Remote.PageMemory());
    }
    private String hint(){
        return !session.online()&&localSearch.hasInitials()&&!CHOOSE.equals(id())?"剧名或拼音首字母":"输入剧名";
    }
    private void change(String target){
        if(CHOOSE.equals(target)||session.online()&&id().equals(target)&&session.platforms().size()>1){
            choose(true);return;
        }
        if(id().equals(target)){goRight();return;}
        cancel();
        if(!session.select(target))return;
        a.menuChanged();
        navigation();display(!word().isEmpty());
        if(word().isEmpty())focus(draft.trim().isEmpty()?input:submit);
    }
    private void navigation(){
        tabs.clear();bar.removeAllViews();
        List<String> ids=session.tabs();
        int width=Math.min(167,508/ids.size());
        for(int i=0;i<ids.size();i++){
            String target=ids.get(i);
            int n=i;
            boolean chosen=id().equals(target);
            boolean provider=session.platforms().contains(target);
            String name=LOCAL.equals(target)?"片库":label(target);
            if(provider&&session.platforms().size()>1)name+="  ▾";
            TextView tab=pill(bar,name,i*width,0,width-4,36,()->change(target));
            tabs.add(tab);
            RemoteSounds.menuItem(tab);
            if(chosen)currentTab=tab;
            tab.setSelected(chosen);
            View.OnFocusChangeListener style=(v,f)->{
                ui.pill(tab,f,chosen,MUTED,18);
            };
            tab.setOnFocusChangeListener(style);style.onFocusChange(tab,false);
            edges(tab,k->{
                if(k==KEYCODE_DPAD_LEFT)focus(n==0?scope:tabs.get(n-1));
                if(k==KEYCODE_DPAD_RIGHT&&n+1<tabs.size())focus(tabs.get(n+1));
                if(k==KEYCODE_DPAD_UP)focus(scope);
                if(k==KEYCODE_DPAD_DOWN&&chosen)goRight();
            });
        }
        input.setHint(hint());
        String title=session.online()&&label(id()).length()>6?label(id())+"    ›":"切换范围    ›";
        scope.setText(title);
    }
    private TextView pill(FrameLayout parent,String title,int x,int y,int w,int h,Runnable action){
        TextView t=ui.button(parent,title,x,y,w,h,false,action);
        View.OnFocusChangeListener style=(v,f)->{
            t.setBackground(ui.box(f?INK:0x12ffffff,0,h/2));t.setTextColor(f?BG:INK);
        };
        t.setOnFocusChangeListener(style);style.onFocusChange(t,false);return t;
    }
    private void form(boolean restore){
        FrameLayout root=a.screen(this::back);
        View exit=pill(root,"‹  返回",51,31,104,38,this::leave);
        ui.label(root,"搜索",172,30,170,39,24,INK,true);
        ui.label(root,"爱看短剧",701,32,207,37,17,MUTED,true).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        ui.put(root,new View(a),372,86,1,420).setBackgroundColor(0x27ffffff);
        bar=ui.put(root,new FrameLayout(a),400,84,508,38);
        right=ui.put(root,new FrameLayout(a),400,127,508,384);
        scope=pill(root,"",52,84,294,38,this::chooseScope);
        RemoteSounds.menuItem(scope);
        input=a.text(root,132,hint(),false,EditorInfo.IME_ACTION_SEARCH);
        FrameLayout.LayoutParams box=(FrameLayout.LayoutParams)input.getLayoutParams();
        box.leftMargin=ui.dx+ui.u(52);box.width=ui.u(294);box.height=ui.u(42);input.setLayoutParams(box);
        input.setInputType(InputType.TYPE_CLASS_TEXT|InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS);
        if(android.os.Build.VERSION.SDK_INT>=26){
            input.setImeOptions(input.getImeOptions()|EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING);
            input.setImportantForAutofill(View.IMPORTANT_FOR_AUTOFILL_NO);
        }
        input.setShowSoftInputOnFocus(false);
        View.OnFocusChangeListener highlight=(v,f)->{
            input.setBackground(ui.box(f?INK:PANEL,0,7));
            input.setTextColor(f?BG:INK);input.setHintTextColor(f?0xff5c626b:MUTED);
        };
        input.setOnFocusChangeListener(highlight);highlight.onFocusChange(input,false);
        input.setOnClickListener(v->ime());
        input.setFilters(new InputFilter[]{new InputFilter.LengthFilter(80)});
        input.setText(draft);input.setSelection(input.length());
        EditText editor=input;
        input.addTextChangedListener(new TextWatcher(){
            public void beforeTextChanged(CharSequence s,int i,int n,int m){}
            public void onTextChanged(CharSequence s,int i,int n,int m){}
            public void afterTextChanged(Editable text){
                if(editor!=input||!editor.isShown())return;
                draft=text.toString();
                if(!word().isEmpty()){cancel();session.submit("");display(false);}
            }
        });
        input.setOnEditorActionListener((v,action,e)->{
            if(v==input&&v.isShown()&&(e==null||e.getAction()==ACTION_UP))search();
            return true;
        });
        input.setOnKeyListener((v,k,e)->{
            if(e.getAction()!=ACTION_DOWN)return false;
            if(k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN){
                a.dismissKeyboard(input);focus(k==KEYCODE_DPAD_UP?scope:submit);return true;
            }
            if(k==KEYCODE_DPAD_RIGHT&&input.getSelectionStart()==input.length()){goRight();return true;}
            if(k==KEYCODE_DPAD_CENTER){if(e.getRepeatCount()==0)ime();return true;}
            if(k==KEYCODE_ENTER||k==KEYCODE_NUMPAD_ENTER){if(e.getRepeatCount()==0)search();return true;}
            return false;
        });
        submit=pill(root,"搜索",52,184,143,35,this::search);
        clear=pill(root,"清空",203,184,143,35,()->{input.setText("");focus(input);});
        edges(exit,k->{if(k==KEYCODE_DPAD_DOWN)focus(scope);});
        edges(scope,k->{
            if(k==KEYCODE_DPAD_UP)focus(exit);
            if(k==KEYCODE_DPAD_DOWN)focus(input);
            if(k==KEYCODE_DPAD_RIGHT)focus(currentTab);
        });
        edges(submit,k->{
            if(k==KEYCODE_DPAD_RIGHT)focus(clear);
            if(k==KEYCODE_DPAD_UP)focus(input);
            if(k==KEYCODE_DPAD_DOWN)focus(letters[0]);
        });
        edges(clear,k->{
            if(k==KEYCODE_DPAD_LEFT)focus(submit);
            if(k==KEYCODE_DPAD_RIGHT)goRight();
            if(k==KEYCODE_DPAD_UP)focus(input);
            if(k==KEYCODE_DPAD_DOWN)focus(letters[4]);
        });
        for(int i=0;i<letters.length;i++){
            int n=i;
            String ch=LETTERS.substring(i,i+1);
            TextView key=ui.button(root,ch,52+i%6*50,232+i/6*39,44,33,false,()->{
                input.append(ch);input.setSelection(input.length());
            });
            letters[i]=key;
            key.setBackground(ui.box(0x12ffffff,0,4));
            key.setOnFocusChangeListener((v,f)->{
                v.setBackground(ui.box(f?INK:0x12ffffff,0,4));key.setTextColor(f?BG:INK);
            });
            edges(letters[i],k->{
                if(k==KEYCODE_DPAD_LEFT&&n%6>0)focus(letters[n-1]);
                if(k==KEYCODE_DPAD_RIGHT){if(n%6==5)goRight();else focus(letters[n+1]);}
                if(k==KEYCODE_DPAD_UP)focus(n<6?(n<3?submit:clear):letters[n-6]);
                if(k==KEYCODE_DPAD_DOWN)focus(n>=30?actions[n%6/2]:letters[n+6]);
            });
        }
        actions[0]=ui.button(root,"退格",52,470,86,37,false,()->{
            if(!draft.isEmpty())input.getText().delete(draft.offsetByCodePoints(draft.length(),-1),draft.length());
        });
        actions[1]=ui.button(root,"系统输入法",145,470,108,37,false,this::ime);
        actions[2]=ui.button(root,"空格",260,470,86,37,false,()->input.append(" "));
        for(int i=0;i<3;i++){
            final int n=i;
            edges(actions[i],k->{
                if(k==KEYCODE_DPAD_LEFT&&n>0)focus(actions[n-1]);
                if(k==KEYCODE_DPAD_RIGHT){if(n==2)goRight();else focus(actions[n+1]);}
                if(k==KEYCODE_DPAD_UP)focus(letters[30+n*2]);
                if(k==KEYCODE_DPAD_DOWN)focus(submit);
            });
        }
        navigation();
        display(restore);
        if(!restore)focus(input);
    }
    private void pick(List<String> ids,int cursor,int origin,Remote.PageMemory window){
        Runnable cancel=()->{
            form(false);focus(origin==-2?currentTab:origin>=0&&origin<rightKeys.size()?rightKeys.get(origin):scope);
        };
        FrameLayout root=a.screen(cancel);
        ui.label(root,"搜索  /  选择范围",52,34,620,42,24,INK,true);
        int start=cursor/SCOPES*SCOPES;
        if(ids.size()>SCOPES)ui.label(root,(start+1)+"–"+Math.min(ids.size(),start+SCOPES)+" / "+ids.size(),
            707,34,200,42,17,MUTED,false).setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
        ui.label(root,"当前关键词",403,103,492,31,16,MUTED,false);
        ui.headline(root,draft.isEmpty()?"尚未输入":draft,403,145,500,80,26);
        ui.label(root,"上下选择，按确定切换搜索范围。",403,253,502,36,16,MUTED,false);
        List<View> cells=new ArrayList<>();
        for(int i=start;i<Math.min(start+SCOPES,ids.size());i++){
            int n=i;String id=ids.get(i);
            Runnable choose=()->{
                if(!session.select(id))return;
                form(!word().isEmpty());
                if(word().isEmpty()&&!draft.trim().isEmpty())focus(submit);
            };
            View item=pill(root,label(id)+(id().equals(id)?"   ✓":""),52,100+i%SCOPES*51,294,41,choose);
            cells.add(item);
            item.setOnKeyListener((v,k,e)->{
                if(e.getAction()!=ACTION_DOWN)return false;
                if(k==KEYCODE_DPAD_RIGHT)return true;
                if(k==KEYCODE_DPAD_LEFT){cancel.run();return true;}
                int next;
                if(k==KEYCODE_PAGE_UP||k==KEYCODE_PAGE_DOWN)
                    next=window.move(n,k==KEYCODE_PAGE_UP?-1:1,ids.size(),SCOPES);
                else if(k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN)next=n+(k==KEYCODE_DPAD_UP?-1:1);
                else return false;
                if(next>=0&&next<ids.size()){
                    if(next/SCOPES==n/SCOPES)focus(cells.get(next-start));else pick(ids,next,origin,window);
                }
                return true;
            });
        }
        focus(cells.get(cursor-start));
    }
    private void search(){
        String text=draft.trim();
        a.dismissKeyboard(input);
        if(text.isEmpty()){input.setError("请输入剧名");focus(input);return;}
        cancel();session.submit(text);
        if(CHOOSE.equals(id())){choose(true);return;}
        if(FAVORITES.equals(id()))favoritesFailed=false;
        display(true);
    }
    private List<Library.Show> visible(){
        if(!valid())return Collections.emptyList();
        switch(id()){
            case LOCAL:return host.visibleLocal();
            case HISTORY:return host.history();
            case FAVORITES:return favorites==null?Collections.emptyList():favorites;
            default:return Collections.emptyList();
        }
    }
    private void display(boolean enter){
        if(!valid()&&!CHOOSE.equals(id())){leave();return;}
        if(FAVORITES.equals(id())&&favorites==null&&!favoritesFailed){
            loadFavorites();render(enter);return;
        }
        if(!word().isEmpty()){
            if(session.online()){
                if(!page().loaded&&page().failed==null){remote(1,false,false,enter);return;}
            }else if(!CHOOSE.equals(id())&&!(FAVORITES.equals(id())&&favoritesFailed)){
                page().replace(localSearch.find(visible(),word()));
                record();
            }
        }
        render(enter);
    }
    private void loadFavorites(){
        if(readingFavorites)return;
        readingFavorites=true;
        int token=++version;
        host.favorites.request(null,false,(items,ok)->{
            if(token!=version||!valid()||!FAVORITES.equals(id()))return;
            boolean enter=right.hasFocus();
            readingFavorites=false;
            favoritesFailed=!ok;
            if(ok){
                favorites=items;
                for(Library.Show show:items)host.project(show);
            }
            display(enter);
        });
    }
    private void record(){
        if(ordinary()&&OnlineLists.publicResults(page().rows))host.recent.searched(id(),word());
    }
    private void remote(int number,boolean last,boolean crossing,boolean enter){
        if(!valid())return;
        Request task=session.begin(number,last,crossing);
        if(task==null)return;
        Station station=a.station,client=station.browse(8000);
        read=client;
        int screen=a.request();
        // Keep the selected result attached across a network page turn. A held
        // direction must not move into the keyboard or open the previous show.
        if(counter!=null&&counter.getParent()==right&&page().loaded&&!page().rows.isEmpty()){
            counter.setText(a.getString(R.string.tv_search_loading_page,number));
        }else render(enter);
        a.io.execute(()->{
            try{
                if(read!=client)return;
                Directory.Page found=host.account.page(client,task.source,task.term,task.number,task.extra);
                a.runOnUiThread(()->{
                    if(!a.current(screen)||station!=a.station||!valid()||!session.accept(task,found))return;
                    read=null;
                    for(Library.Show show:found.rows)host.project(show);
                    if(task.number==1)record();
                    render(right.hasFocus());
                });
            }catch(Exception error){
                a.runOnUiThread(()->{
                    if(!a.current(screen)||station!=a.station||!valid()||!session.fail(task))return;
                    read=null;
                    if(error instanceof Station.Denied){a.denied(station);return;}
                    render(right.hasFocus());
                });
            }
        });
    }
    private boolean ordinary(){return !host.account.adult&&!host.account.localAdult;}
    private void suggestions(){
        String source=id();
        boolean local=!session.online();
        List<Library.Show> visible=local&&ordinary()?visible():Collections.emptyList();
        List<String> prior=ordinary()?new ArrayList<>(host.recent.searches(source)):Collections.emptyList();
        if(local)for(Iterator<String> it=prior.iterator();it.hasNext();)
            if(!localSearch.contains(visible,it.next()))it.remove();
        List<List<View>> lines=new ArrayList<>();
        int y=1;
        if(!prior.isEmpty()){
            ui.label(right,"最近搜索",0,y,280,30,17,MUTED,true);
            clearRecent=pill(right,"清空记录",382,y,123,30,()->{
                host.recent.clearSearches(source);drawResults();
                if(rightKeys.isEmpty())focus(input);else goRight();
            });
            edges(clearRecent,k->{
                if(k==KEYCODE_DPAD_LEFT)focus(input);
                if(k==KEYCODE_DPAD_UP)focus(currentTab);
                if(k==KEYCODE_DPAD_DOWN)focus(rightKeys.get(0));
            });
            y=keywords(prior,lines,y+36,Collections.emptyList())+7;
        }
        if(ordinary()&&!local){
            if(!charts.containsKey(source)){
                List<Library.Show> cached=host.popular(source);
                if(cached==null)loadPopular();
                else charts.put(source,cached);
            }
            if(charts.containsKey(source))visible=charts.get(source);
        }
        List<String> suggestions=OnlineLists.keywords(visible,6);
        if(!suggestions.isEmpty()){
            String title=!local?"热榜剧名":LOCAL.equals(source)?"片库剧名":FAVORITES.equals(source)?"收藏剧名":"最近看过";
            ui.label(right,title,0,y,490,30,17,MUTED,true);
            keywords(suggestions,lines,y+36,visible);
        }
        if(rightKeys.isEmpty())ui.label(right,"在输入框按确定打开系统输入法",0,32,507,34,16,MUTED,false);
        if(clearRecent!=null)rightKeys.add(clearRecent);
    }
    private View posterKey(Library.Show show,String title,int x,int y,int height,Runnable action){
        FrameLayout tile=ui.put(right,new FrameLayout(a),x,y,247,height);
        tile.setContentDescription(title);tile.setFocusable(true);tile.setOnClickListener(v->action.run());
        int h=height-8,w=h*5/7;
        Library.Season season=show.latest();
        TextView fallback=initial(tile,title,4,4,w,h);
        ImageView art=ui.put(tile,new ImageView(a),4,4,w,h);
        art.setBackground(ui.box(0,0,5));art.setClipToOutline(true);
        a.posters.bind(art,a.station,season.poster.isEmpty()?season.wide:season.poster,fallback);
        TextView name=ui.headline(tile,title,w+14,2,222-w,height-4,16);
        boolean pinned=show.pinnedAt()>0;
        View.OnFocusChangeListener style=(v,f)->{
            tile.setBackground(ui.box(f?INK:0x10ffffff,0,7));
            name.setTextColor(pinned?(f?CTA:PINNED):f?BG:INK);
        };
        tile.setOnFocusChangeListener(style);style.onFocusChange(tile,false);
        return tile;
    }
    private int keywords(List<String> terms,List<List<View>> lines,int y,List<Library.Show> shows){
        Map<String,Library.Show> byTitle=new HashMap<>();
        for(Library.Show show:shows){
            String title=show.title.trim();
            if(!byTitle.containsKey(title)&&!LocalCatalog.mature(show))byTitle.put(title,show);
            if(byTitle.keySet().containsAll(terms))break;
        }
        int bottom=382;
        int step=shows.isEmpty()?43:Math.min(104,(bottom-y)/3);
        for(int i=0;i<terms.size();i++){
            String title=terms.get(i);
            int col=i%2;
            if(col==0)lines.add(new ArrayList<>());
            int row=lines.size()-1;
            Runnable use=()->{
                input.setText(title);input.setSelection(input.length());search();
            };
            int x=col*258,top=y+i/2*step;
            View key;
            if(byTitle.containsKey(title))key=posterKey(byTitle.get(title),title,x,top,step-6,use);
            else{
                TextView chip=pill(right,title,x,top,247,37,use);
                chip.setGravity(Gravity.START|Gravity.CENTER_VERTICAL);
                chip.setPadding(ui.u(14),0,ui.u(14),0);
                key=chip;
            }
            lines.get(row).add(key);rightKeys.add(key);
            edges(key,k->{
                if(k==KEYCODE_DPAD_LEFT)focus(col==0?input:lines.get(row).get(0));
                if(k==KEYCODE_DPAD_RIGHT&&col+1<lines.get(row).size())focus(lines.get(row).get(col+1));
                if(k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN){
                    int next=row+(k==KEYCODE_DPAD_UP?-1:1);
                    if(next<0)focus(clearRecent==null?currentTab:clearRecent);
                    else if(next<lines.size()){
                        List<View> nearby=lines.get(next);
                        focus(nearby.get(Math.min(col,nearby.size()-1)));
                    }
                }
            });
        }
        return y+(terms.size()+1)/2*step;
    }
    // Optional suggestions never block input or replace the current results.
    private void loadPopular(){
        if(read!=null||!valid()||!session.online())return;
        int screen=a.request();
        String id=id();
        Station station=a.station,client=station.browse(4000);
        read=client;
        a.io.execute(()->{
            List<Library.Show> popular=new ArrayList<>();
            try{
                if(read!=client)return;
                OnlineCatalog menu=host.account.page(client,id,"",1).menu;
                if(read==client&&menu!=null&&!menu.ranks.isEmpty()){
                    Directory.Page first=host.account.category(client,menu,menu.ranks.get(0),Collections.emptyMap(),1);
                    popular.addAll(OnlineLists.popular(id,first));
                }
            }catch(Station.Denied denied){
                a.runOnUiThread(()->{
                    if(a.current(screen)&&a.station==station&&read==client&&valid())a.denied(station);
                });
                return;
            }catch(Exception unavailable){/* No chart. Keep manual entry and recent searches available. */}
            a.runOnUiThread(()->{
                if(!a.current(screen)||station!=a.station||read!=client||!valid()||!ordinary())return;
                read=null;charts.put(id,popular);
                if(popular.isEmpty()||!word().isEmpty())return;
                View previous=right.findFocus();
                boolean clearing=previous!=null&&previous==clearRecent;
                int cursor=rightKeys.indexOf(previous);
                drawResults();
                if(clearing&&clearRecent!=null)focus(clearRecent);
                else if(cursor>=0&&cursor<rightKeys.size())focus(rightKeys.get(cursor));
            });
        });
    }
    // A detail may have changed a favorite or the order of Continue.
    void results(){
        favorites=null;favoritesFailed=false;
        form(!word().isEmpty());
    }
    private boolean pageKey(int key){
        if(key!=KEYCODE_PAGE_UP&&key!=KEYCODE_PAGE_DOWN)return false;
        Page page=page();
        if(page.failed!=null||word().isEmpty()||session.busy()||readingFavorites)return false;
        boolean up=key==KEYCODE_PAGE_UP;
        if(!page.rows.isEmpty())move(page.index,up?-SIZE:SIZE);
        else if(up&&page.number>1||!up&&page.more)remote(page.number+(up?-1:1),up,false,true);
        return true;
    }
    private void messageActions(){
        for(View action:rightKeys)remoteKeys(action,(v,k,e)->{
            if(e.getAction()!=ACTION_DOWN)return false;
            if(pageKey(k))return true;
            if(k<KEYCODE_DPAD_UP||k>KEYCODE_DPAD_RIGHT)return false;
            int i=rightKeys.indexOf(v);
            if(k==KEYCODE_DPAD_UP)focus(currentTab);
            if(k==KEYCODE_DPAD_LEFT)focus(i==0?input:rightKeys.get(i-1));
            if(k==KEYCODE_DPAD_RIGHT&&i+1<rightKeys.size())focus(rightKeys.get(i+1));
            return true;
        });
    }
    private void render(boolean enter){
        drawResults();
        if(enter)goRight();
    }
    private void drawResults(){
        clearRecent=null;counter=null;rightKeys.clear();right.removeAllViews();
        a.posters.clearRequests();
        Page page=page();
        List<Library.Show> rows=page.rows;
        int number=page.number;
        boolean more=page.more;
        String term=word();
        if(CHOOSE.equals(id())){
            ui.headline(right,"想在哪个平台找剧？",0,30,492,65,23);
            rightKeys.add(pill(right,"选择平台",0,120,145,42,()->choose(true)));
            messageActions();return;
        }
        if(session.busy()||readingFavorites){
            ui.status(right,session.busy()?"正在搜索…":"正在读取收藏…",0,54,490,true);
            rightKeys.add(pill(right,"切换范围",0,135,145,42,this::chooseScope));
            messageActions();return;
        }
        if(FAVORITES.equals(id())&&favoritesFailed){
            ui.status(right,"暂时无法读取收藏",0,54,490,false);
            rightKeys.add(pill(right,"重试",0,135,130,42,()->{favoritesFailed=false;display(true);}));
            rightKeys.add(pill(right,"切换范围",145,135,145,42,this::chooseScope));
            messageActions();return;
        }
        if(page.failed!=null){
            Request task=page.failed;
            ui.headline(right,"第 "+task.number+" 页暂时无法加载",0,30,492,80,21);
            if(page.loaded)ui.label(right,"按返回查看上次的搜索结果。",0,112,507,34,16,MUTED,false);
            rightKeys.add(pill(right,"重试",0,162,140,42,()->remote(task.number,task.last,task.crossing,true)));
            if(session.choices().size()>1)rightKeys.add(pill(right,"切换范围",154,162,155,42,this::chooseScope));
            messageActions();return;
        }
        if(term.isEmpty()||session.online()&&!page.loaded){suggestions();return;}
        if(rows.isEmpty()){
            String message=more||number>1?"本页没有匹配「"+term+"」的剧集":"未找到「"+term+"」";
            ui.headline(right,message,0,29,492,80,21);
            if(page.emptyDirection!=0){
                String next=page.emptyDirection<0?"上一页":"下一页";
                ui.label(right,"选择「"+next+"」继续查找，或修改关键词。",0,113,507,34,16,MUTED,false);
            }
            rightKeys.add(pill(right,"修改关键词",0,165,172,42,()->focus(input)));
            if(number>1)rightKeys.add(pill(right,"上一页",181,165,127,42,()->remote(number-1,true,false,true)));
            if(more)rightKeys.add(pill(right,"下一页",number>1?319:181,165,127,42,()->remote(number+1,false,false,true)));
            else if(number==1&&session.choices().size()>1)rightKeys.add(pill(right,"切换范围",181,165,155,42,this::chooseScope));
            messageActions();return;
        }
        counter=ui.label(right,count(page),0,346,230,33,15,MUTED,false);
        for(int i=0;i<SIZE;i++)resultRows[i]=ui.put(right,new FrameLayout(a),0,2+i*56,505,52);
        bindWindow();
    }
    private TextView initial(FrameLayout parent,String title,int x,int y,int width,int height){
        String name=title.trim();
        String first=name.isEmpty()?"":name.substring(0,name.offsetByCodePoints(0,1));
        TextView fallback=ui.label(parent,first,x,y,width,height,17,INK,true);
        fallback.setGravity(Gravity.CENTER);
        fallback.setBackground(ui.box(0xff374051,0,4));
        fallback.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
        return fallback;
    }
    // Keep the six focusable containers attached. A second D-pad event can arrive
    // before a newly created view has been laid out and send focus to the keyboard.
    private void bindWindow(){
        Page page=page();
        List<Library.Show> rows=page.rows;
        int start=page.index/SIZE*SIZE;
        for(View key:rightKeys)if(key instanceof TextView)right.removeView(key);
        rightKeys.clear();
        for(FrameLayout row:resultRows)row.removeAllViews();
        counter.setText(count(page));
        for(int i=start;i<Math.min(start+SIZE,rows.size());i++){
            int n=i;
            Library.Show show=rows.get(i);
            Library.Season s=show.latest();
            FrameLayout row=resultRows[i%SIZE];
            row.setVisibility(View.VISIBLE);
            rightKeys.add(row);
            row.setFocusable(true);row.setClickable(true);
            row.setBackground(ui.box(0x12ffffff,0,7));
            TextView fallback=initial(row,show.title,6,4,34,44);
            ImageView cover=ui.put(row,new ImageView(a),6,4,34,44);
            a.posters.bind(cover,a.station,s.poster.isEmpty()?s.wide:s.poster,fallback);
            boolean pinned=show.pinnedAt()>0;
            String info=(LocalCatalog.mature(show)?"18+   ":"")+OnlineLists.searchMeta(show);
            int w=info.length()>10?172:126;
            TextView name=ui.label(row,show.title,53,0,436-w,52,17,pinned?PINNED:INK,true);
            TextView meta=ui.label(row,info,492-w,0,w,52,15,MUTED,false);
            meta.setGravity(Gravity.END|Gravity.CENTER_VERTICAL);
            row.setContentDescription(show.title+(show.pinnedAt()>0?"，已置顶":"")+" "+info);
            View.OnFocusChangeListener style=(v,f)->{
                row.setBackground(ui.box(f?INK:0x12ffffff,0,7));
                name.setTextColor(pinned?(f?CTA:PINNED):f?BG:INK);meta.setTextColor(f?PANEL:MUTED);
            };
            style.onFocusChange(row,row.hasFocus());
            row.setOnFocusChangeListener((v,f)->{
                style.onFocusChange(v,f);
                if(f){page.index=n;counter.setText(count(page));}
                if(!f||session.online())host.prefetch(v,show,f);
            });
            if(session.online()&&row.hasFocus())host.prefetch(row,show,true);
            row.setOnClickListener(v->{
                if(session.busy()||!v.isShown())return;
                page.index=n;a.dismissKeyboard(input);cancel();host.open(show);
            });
            remoteKeys(row,(v,k,e)->{
                if(e.getAction()!=ACTION_DOWN)return false;
                if(k==KEYCODE_DPAD_LEFT){focus(input);return true;}
                if(session.busy())return k==KEYCODE_DPAD_UP||k==KEYCODE_DPAD_DOWN||
                    k==KEYCODE_DPAD_RIGHT||k==KEYCODE_PAGE_UP||k==KEYCODE_PAGE_DOWN;
                if(k==KEYCODE_DPAD_RIGHT){if(rightKeys.size()>Math.min(SIZE,rows.size()-start))focus(rightKeys.get(rightKeys.size()-1));return true;}
                if(pageKey(k))return true;
                if(k!=KEYCODE_DPAD_UP&&k!=KEYCODE_DPAD_DOWN)return false;
                if(k==KEYCODE_DPAD_UP&&n==0&&page.number==1)focus(currentTab);
                else move(n,k==KEYCODE_DPAD_UP?-1:1);
                return true;
            });
        }
        for(int i=rightKeys.size();i<SIZE;i++)resultRows[i].setVisibility(View.INVISIBLE);
        if(start>0||page.number>1)pageButton(start,-1,244);
        if(start+SIZE<rows.size()||page.more)pageButton(start,1,379);
    }
    private String count(Page page){
        String item=a.getString(R.string.tv_counter,page.index+1,page.rows.size());
        return session.online()?"第 "+page.number+" 页   ·   "+item:item;
    }
    private void pageButton(int start,int dir,int x){
        Page page=page();
        List<Library.Show> rows=page.rows;
        String text=OnlineLists.searchTurnLabel(start,rows.size(),SIZE,dir);
        View btn=ui.button(right,text,x,346,125,36,false,()->move(page.index,dir*SIZE));
        rightKeys.add(btn);
        remoteKeys(btn,(v,k,e)->{
            if(e.getAction()!=ACTION_DOWN)return false;
            if(pageKey(k))return true;
            if(k==KEYCODE_DPAD_UP)focus(rightKeys.get(page.index%SIZE));
            if(k==KEYCODE_DPAD_LEFT){
                int i=rightKeys.indexOf(btn)-1;
                focus(i<Math.min(SIZE,rows.size()-start)?input:rightKeys.get(i));
            }
            if(k==KEYCODE_DPAD_RIGHT)focus(rightKeys.get(rightKeys.size()-1));
            return k>=KEYCODE_DPAD_UP&&k<=KEYCODE_DPAD_RIGHT;
        });
    }
    private void move(int origin,int delta){
        if(session.busy())return;
        Page page=page();
        int count=page.rows.size(),target=origin+delta;
        boolean step=Math.abs(delta)==1;
        if(target<0&&page.number>1){remote(page.number-1,true,step,true);return;}
        if(target>=count&&page.more&&origin/SIZE==(count-1)/SIZE){remote(page.number+1,false,step,true);return;}
        target=step?Remote.move(origin,delta,count):page.screen(delta/SIZE,SIZE);
        if(target/SIZE!=origin/SIZE){page.index=target;a.posters.clearRequests();bindWindow();}
        focus(rightKeys.get(target%SIZE));
    }
}

# ls commands
abbr -g -a l ls
abbr -g -a la ls -a
abbr -g -a ll ls -l
abbr -g -a lla ls -la

# git commands
abbr -g -a g git
abbr -g -a gcl git clone
abbr -g -a gph git push
abbr -g -a gphf git push -f
abbr -g -a gpl git pull
abbr -g -a gplr git pull --rebase
abbr -g -a gst git status
abbr -g -a gcm git commit -m
abbr -g -a gcam git commit -am
abbr -g -a gco git commit
abbr -g -a gca git commit -a --amend
abbr -g -a gcan git commit --amend -a --no-edit
abbr -g -a gitweb "open (git remote get-url origin)"
abbr -g -a gwp git worktree prune -v
abbr -g -a gwl git worktree list

# others
abbr -g -a reload exec fish
abbr -g -a c "clear && printf '\e[3J'"
abbr -g -a df df -h
abbr -g -a less more
abbr -g -a www python3 -m http.server 8000
abbr -g -a untar tar -zxvf

# brew commands
abbr -g -a bu "fisher update && brew update && brew upgrade --yes && pnpm update -g --latest && goup && pnx skills update -g && amp-skills-sync && claude update && brew cleanup -s && pnpm store prune && go clean -cache"

# coding agents
abbr -g -a oc "opencode"
abbr -g -a yolo claude --dangerously-skip-permissions

# aria2c download
abbr -g -a fastdl 'aria2c -x16 -s16 -k1M'

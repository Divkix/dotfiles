function amp-skills-sync --description "Mirror ~/.agents/skills into your Amp personal skills repo so orbs get them"
    # One-way Mac -> Amp. Only deletes skills it copied before (listed in .synced-from-mac),
    # so skills created in Amp itself are left alone. Never fails, so `bu` keeps going.
    set -l src ~/.agents/skills
    set -l current $src/*/SKILL.md
    if test (count $current) -eq 0
        echo "amp-skills-sync: no skills in $src, skipping" >&2
        return 0
    end
    set current (path basename (path dirname $current))

    set -l work (mktemp -d)
    set -l repo $work/skills
    if not amp clone user-skills $repo >/dev/null 2>$work/err
        echo "amp-skills-sync: clone failed, skipping: "(string join ' ' <$work/err) >&2
        rm -rf $work
        return 0
    end

    set -l manifest $repo/.synced-from-mac
    set -l previous
    test -f $manifest; and set previous (string match -r '^[a-z0-9][a-z0-9-]*$' <$manifest)
    for name in $previous
        contains -- $name $current; or rm -rf $repo/$name
    end
    for name in $current
        rsync -a --copy-links --delete --exclude __pycache__ --exclude .DS_Store $src/$name/ $repo/$name/
    end
    printf '%s\n' $current >$manifest

    git -C $repo add -A
    set -l changed (git -C $repo diff --cached --name-only | string match -v .synced-from-mac | string split -f1 / | sort -u)
    if test (count $changed) -eq 0
        echo "amp-skills-sync: Amp skills already match $src"
    else if git -C $repo commit -q -m "chore(skills): sync from ~/.agents/skills"; and git -C $repo push -q origin HEAD
        echo "amp-skills-sync: pushed "(count $changed)" skill(s): "(string join ', ' $changed)
    else
        echo "amp-skills-sync: commit or push failed; Amp skills unchanged" >&2
    end
    rm -rf $work
    return 0
end

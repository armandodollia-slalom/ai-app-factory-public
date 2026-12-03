# The factory pin the job installs the engine from (filled into every CI setup by `factory render`: one source): the
# base branch's for the rule gate (`pin_ref`, set before; a base that pins no factory fails closed), else this checkout's.
if [ -n "$pin_ref" ] && ! git cat-file -e "$pin_ref:.factory/factory.json" 2>/dev/null; then echo "The base branch $pin_ref pins no factory (.factory/factory.json): the rule gate runs only the engine the base pins, so it fails closed. Merge the factory's installation first."; exit 1; fi
pin=$(if [ -n "$pin_ref" ]; then git show "$pin_ref:.factory/factory.json"; else cat .factory/factory.json; fi)
version=$(node -p "JSON.parse(process.argv[1]).version" "$pin")
source=$(node -p "JSON.parse(process.argv[1]).source || ''" "$pin")
